import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {archivedRun,archiveFamilies,archiveBudget,classifyArchive} from '../../src/storage/archives';
import {retentionPolicy,type RetentionPolicy} from '../../src/storage/retention-policy';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
import {recordSettlement,runRetentionMaintenance,retentionDay} from '../../src/storage/retention-store';
import {runDigest} from '../../src/storage/digests';
const now=100*retentionDay;
async function fixture(fn:(s:Store,c:ControlService,root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-retention-findings-')),s=await Store.open(root,join(root,'data'));s.acquire();s.digests=false;const c=new ControlService(s,{} as never);try{await fn(s,c,root);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}}
function seed(s:Store,id:string,stable=id,revision=1){s.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'identity-'+id,JSON.stringify({origin:'lead',workspace:s.project,source:'return null;'}),'failed');s.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(stable,revision,id,'identity-'+id);recordSettlement(s,id,1);}
test('service failure reason without RunSettled survives archive GC reopen inspect and digest',()=>fixture(async(s,c,root)=>{
 s.transaction(()=>{seed(s,'failed');s.event('failed','ServiceBlocked',{message:'ADAPTER_INIT_FAILED token=private-value'});});
 expect(s.db.query("SELECT 1 FROM run_events WHERE type='RunSettled'").get()).toBeNull();
 runRetentionMaintenance(s,{protectNewest:1},()=>now,['failed']);
 expect(archivedRun(s,'failed')?.summary).toBe('ADAPTER_INIT_FAILED token=[REDACTED]');
 s.release();const peer=await Store.open(root,join(root,'data'));peer.acquire();try{const service=new ControlService(peer,{} as never);expect(JSON.stringify(await service.inspect('failed'))).toContain('ADAPTER_INIT_FAILED');expect((await runDigest(peer,'failed')).body).toContain('ADAPTER_INIT_FAILED');expect(service.status('failed').state).toBe('failed');}finally{peer.release();peer.close();s.acquire();}
}));
test('newer terminal event supersedes older reason and unrelated prose never wins',()=>fixture(async(s)=>{
 s.transaction(()=>{seed(s,'failed');s.event('failed','ServiceBlocked',{message:'OLD_FAILURE'});s.event('failed','RunSettled',{error:'NEW_FAILURE'});s.event('failed','WorkflowTitled',{title:'not a failure'});});runRetentionMaintenance(s,{protectNewest:1},()=>now,['failed']);expect(archivedRun(s,'failed')?.summary).toBe('NEW_FAILURE');
}));

test('indexed family keysets materialize bounded rows across thousands and retries do not move cursors',()=>fixture(async(s)=>{
 s.transaction(()=>{for(let i=0;i<3000;i++)seed(s,'r'+i);});
 const query=s.db.query.bind(s.db);let materialized=0,queries=0;
 s.db.query=((sql:string)=>{queries++;const statement=query(sql);const all=statement.all.bind(statement);statement.all=((...args:any[])=>{const result=all(...args);materialized+=result.length;return result;}) as typeof statement.all;return statement;}) as typeof s.db.query;
 const first=archiveFamilies(s,0,1);expect(first).toHaveLength(1);expect(materialized).toBe(2);expect(queries).toBe(2);s.db.query=query;
 s.transaction(()=>seed(s,'retry','r0',2));expect(archiveFamilies(s,first[0]!.cursor,1)[0]!.id).toBe('r1');
 const scheduler=new RetentionScheduler(s,{familyBatch:1,artifactBatch:1,protectNewest:1},()=>now);await scheduler.tick();expect(scheduler.nextDelay).toBe(1000);await scheduler.close();
}));
test('oversized family is explicitly protected atomically with no deleted evidence',()=>fixture(async(s)=>{
 s.transaction(()=>{for(let i=0;i<=archiveBudget.members;i++)seed(s,'r'+i,'family',i+1);});const family=archiveFamilies(s,0,1)[0]!;
 expect(classifyArchive(s,family,retentionPolicy() as RetentionPolicy,now,true).reason).toBe('FAMILY_TOO_LARGE');
 const result=runRetentionMaintenance(s,{familyBatch:1},()=>now,['family']);expect(result.skippedReasons).toContainEqual({reason:'FAMILY_TOO_LARGE',count:1});expect(s.db.query('SELECT 1 FROM run_archives').get()).toBeNull();expect((s.db.query('SELECT COUNT(*) AS n FROM proposal_revisions').get() as any).n).toBe(archiveBudget.members+1);
}));
test('file-only continuation does not restart either exhausted SQL phase',()=>fixture(async(s)=>{
 s.transaction(()=>seed(s,'protected'));for(let i=0;i<8;i++)await s.artifact('protected',{i});
 const scheduler=new RetentionScheduler(s,{familyBatch:1,artifactBatch:1,protectNewest:1},()=>now);await scheduler.tick();
 const query=s.db.query.bind(s.db);let scans=0;s.db.query=((sql:string)=>{if(sql.includes('FROM retention_families WHERE sequence>')||sql.includes('FROM runs r LEFT JOIN retention_runs'))scans++;return query(sql);}) as typeof s.db.query;
 for(let i=0;i<4;i++)await scheduler.tick();s.db.query=query;expect(scans).toBe(0);expect(scheduler.nextDelay).toBe(1000);await scheduler.close();
}));
