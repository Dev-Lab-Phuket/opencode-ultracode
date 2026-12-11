import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {archiveFamilies,archiveWithinBudget,archivedRun,classifyArchive} from '../../src/storage/archives';
import {retentionDefaults,retentionPolicy,type RetentionPolicy} from '../../src/storage/retention-policy';
import {retentionReport} from '../../src/storage/retention-report';
import {recordSettlement,retentionDay,runRetentionMaintenance} from '../../src/storage/retention-store';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
const now=100*retentionDay;
async function fixture(fn:(s:Store,root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-close-gaps-')),s=await Store.open(root,join(root,'data'));s.acquire();s.digests=false;new ControlService(s,{} as never);try{await fn(s,root);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}}
function seed(s:Store,id:string,stable=id,revision=1,state='failed'){s.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'i-'+id,JSON.stringify({origin:'lead',workspace:s.project,source:'return null;',baseline:null}),state);s.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(stable,revision,id,'i-'+id);recordSettlement(s,id,1);}
test('family policy defaults and every inclusive boundary are validated',()=>{
 expect(retentionPolicy()).toEqual(retentionDefaults);
 for(const [key,max,defaultValue] of [['familyMembers',10000,1000],['familyRows',1000000,100000],['familyBytes',536870912,67108864],['familyArtifactBytes',536870912,67108864]] as const){
  expect(retentionDefaults[key]).toBe(defaultValue);
  for(const value of [1,max])expect((retentionPolicy({[key]:value}) as RetentionPolicy)[key]).toBe(value);
  for(const value of [0,-1,max+1,1.5,null,Infinity,Number.MAX_SAFE_INTEGER+1])expect(()=>retentionPolicy({[key]:value})).toThrow('RETENTION_POLICY');
 }
});
test('default oversized family retains every member and artifact; explicit higher policy archives atomically',()=>fixture(async s=>{
 s.transaction(()=>{for(let i=0;i<1001;i++)seed(s,'m'+i,'family',i+1);});
 const ref=await s.artifact('m0',{evidence:'keep'});s.transaction(()=>s.reference('m0',ref));
 const before=s.db.query('SELECT id,identity,snapshot FROM runs ORDER BY id').all();
 expect(runRetentionMaintenance(s,{familyBatch:1},()=>now,['family']).familiesArchived).toBe(0);
 expect(s.db.query('SELECT id,identity,snapshot FROM runs ORDER BY id').all()).toEqual(before);
 expect(s.db.query('SELECT COUNT(*) AS n FROM proposal_revisions').get()).toEqual({n:1001});expect(s.db.query('SELECT COUNT(*) AS n FROM run_archives').get()).toEqual({n:0});
 expect(await s.readArtifact(ref)).toEqual({evidence:'keep'});expect(s.db.query('SELECT 1 FROM artifact_refs WHERE hash=?').get(ref.hash)).not.toBeNull();
 const setting={familyMembers:1001,familyRows:200000,familyBytes:128*1024*1024,familyArtifactBytes:128*1024*1024,familyBatch:1};
 const report=await retentionReport(s,setting,now,['family']);expect(report.archive.eligible).toBe(1);expect(report.archive.coverage.complete).toBe(true);
 s.db.query("UPDATE runs SET parent='dependency' WHERE id='m0'").run();expect((await retentionReport(s,setting,now,['family'])).archive.skippedReasons).toContainEqual({reason:'DEPENDENT_LINEAGE',count:1});s.db.query("UPDATE runs SET parent=NULL WHERE id='m0'").run();
 const result=runRetentionMaintenance(s,setting,()=>now,['family']);expect(result.familiesArchived).toBe(1);expect(result.attemptsArchived).toBe(1001);
 expect(s.db.query('SELECT COUNT(*) AS n FROM run_archives').get()).toEqual({n:1001});
}),20000);
test('row byte and artifact budget probes use resolved policy at exact boundaries',()=>fixture(async s=>{
 s.transaction(()=>seed(s,'r'));
 const f=archiveFamilies(s)[0]!;const bytes=(s.db.query('SELECT length(CAST(id AS BLOB))+length(CAST(identity AS BLOB))+length(CAST(snapshot AS BLOB))+length(CAST(state AS BLOB))+length(CAST(generation AS BLOB))+length(CAST(seq AS BLOB))+length(CAST(calls AS BLOB))+length(CAST(attempts AS BLOB)) AS n FROM runs').get() as {n:number}).n;
 expect(archiveWithinBudget(s,f,{...retentionDefaults,familyRows:1,familyBytes:bytes})).toBe(true);
 expect(archiveWithinBudget(s,f,{...retentionDefaults,familyBytes:bytes-1})).toBe(false);
 s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run('r','op','{}','a','child','input','settled',null,100,1,1);
 expect(archiveWithinBudget(s,f,{...retentionDefaults,familyRows:1})).toBe(false);
 expect(archiveWithinBudget(s,f,{...retentionDefaults,familyRows:2,familyArtifactBytes:100})).toBe(true);
 expect(archiveWithinBudget(s,f,{...retentionDefaults,familyArtifactBytes:99})).toBe(false);
}));
test('report discloses sampled zero, exact selected coverage and full inspection coverage',()=>fixture(async s=>{
 s.transaction(()=>{for(let i=0;i<101;i++)seed(s,'r'+i);});
 const report=await retentionReport(s,undefined,now);expect(report.archive.eligible).toBe(0);expect(report.archive.coverage).toEqual({scope:'store',examined:100,total:101,limit:100,complete:false,continuation:true,estimate:'lower-bound'});
 expect(report.inspection.coverage).toMatchObject({examined:101,total:101,complete:true});expect(report.estimate.kind).toBe('lower-bound');expect(report.estimate.complete).toBe(false);
 const selected=await retentionReport(s,undefined,now,['r100']);expect(selected.archive.eligible).toBe(1);expect(selected.archive.coverage).toMatchObject({scope:'selected',examined:1,total:1,complete:true,continuation:false});
}));
test('mixed thousands stay bounded and cheap denials never probe payload budgets; file-only ticks skip SQL phases',()=>fixture(async s=>{
 s.transaction(()=>{for(let i=0;i<2400;i++){seed(s,'r'+i);if(i%2===0)s.db.query('INSERT INTO run_archives VALUES(?,?)').run('r'+i,'{}');}seed(s,'newest','newest',1,'succeeded');s.db.query('UPDATE retention_runs SET details_expired_at=1').run();});
 const query=s.db.query.bind(s.db);let queries=0,materialized=0,probes=0,phases=0;
 s.db.query=((sql:string)=>{queries++;if(sql.includes(' AS bytes'))probes++;if(sql.includes('FROM retention_families WHERE sequence>')||sql.includes('FROM runs r LEFT JOIN retention_runs'))phases++;const st=query(sql),all=st.all.bind(st),get=st.get.bind(st);st.all=((...args:any[])=>{const rows=all(...args);materialized+=rows.length;return rows;}) as typeof st.all;st.get=((...args:any[])=>{const row=get(...args);if(row)materialized++;return row;}) as typeof st.get;return st;}) as typeof s.db.query;
 try{
  const policy={...retentionDefaults,familyBatch:2,protectNewest:1};
  for(const [id,expected] of [['r0','ALREADY_ARCHIVED'],['r1','LATEST_NOT_SUCCEEDED'],['newest','NEWEST_PROTECTED']])expect(classifyArchive(s,archiveFamilies(s,0,1,[id!],policy)[0]!,policy,now).reason).toBe(expected);
  expect(probes).toBe(0);expect(queries).toBeLessThan(20);expect(materialized).toBeLessThan(20);
  queries=materialized=probes=0;
  const scheduler=new RetentionScheduler(s,policy,()=>now);await scheduler.tick();expect(queries).toBeLessThan(100);expect(materialized).toBeLessThan(100);expect(probes).toBe(0);expect(scheduler.nextDelay).toBe(1000);
  console.log('CLOSE_GAPS_MIXED_BATCH',JSON.stringify({families:2401,familyBatch:2,queries,materialized,probes}));
  s.db.query=query;await scheduler.close();
 }finally{s.db.query=query;}
 // Exhausted SQL phases with a large retained inventory and a file-only continuation.
 s.db.query('INSERT INTO retention_cycle VALUES(1,1,1,1) ON CONFLICT(id) DO UPDATE SET active=1,inspection_done=1,archive_done=1').run();
 for(let i=0;i<8;i++)await s.artifact('reserved',{i});
 const scheduler=new RetentionScheduler(s,{familyBatch:2,artifactBatch:1},()=>now);phases=0;
 s.db.query=((sql:string)=>{if(sql.includes('FROM retention_families WHERE sequence>')||sql.includes('FROM runs r LEFT JOIN retention_runs'))phases++;return query(sql);}) as typeof s.db.query;
 try{for(let i=0;i<4;i++)await scheduler.tick();expect(phases).toBe(0);expect(scheduler.nextDelay).toBe(1000);}finally{s.db.query=query;await scheduler.close();}
}));
test('real ControlService adapter initialization failure produces durable summary through archive GC and reopen',()=>fixture(async(s,root)=>{
 s.transaction(()=>seed(s,'failure','failure',1,'paused'));
 let adapterCalls=0,deliveries=0;
 const c=new ControlService(s,{adapter:async()=>{adapterCalls++;throw Error('ADAPTER_INIT_FAILED');},delivery:()=>({inspect:async()=>'absent',send:async()=>{deliveries++;}})} as never);
 c.resume('failure');await c.wait('failure');expect(adapterCalls).toBe(1);expect(deliveries).toBe(1);
 expect(s.db.query("SELECT type FROM run_events WHERE run_id='failure' AND type='ServiceBlocked'").get()).not.toBeNull();expect(s.db.query("SELECT 1 FROM run_events WHERE type='RunSettled'").get()).toBeNull();
 const delivery=s.db.query("SELECT blob FROM completion_deliveries WHERE run_id='failure'").get() as {blob:string};
 const result=runRetentionMaintenance(s,undefined,()=>now,['failure']);expect(result.familiesArchived).toBe(1);expect(result.artifacts?.filesDeleted).toBeGreaterThan(0);await expect(readFile(join(s.root,'artifacts',delivery.blob))).rejects.toThrow();expect(archivedRun(s,'failure')?.summary).toBe('Error: ADAPTER_INIT_FAILED');
 s.release();const peer=await Store.open(root,join(root,'data'));peer.acquire();try{const restored=new ControlService(peer,{} as never);expect(JSON.stringify(await restored.inspect('failure'))).toContain('ADAPTER_INIT_FAILED');expect(restored.status('failure').state).toBe('failed');}finally{peer.release();peer.close();s.acquire();}
}));
