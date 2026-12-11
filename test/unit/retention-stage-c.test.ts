import {test,expect} from 'bun:test';
import {mkdtemp,rm,writeFile,readFile,symlink,mkdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Store,bytesHash} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {runRetentionMaintenance,recordSettlement,retentionDay} from '../../src/storage/retention-store';
import {compactRetention} from '../../src/storage/retention-compact';
import {artifactProtected,releaseArchiveReferences} from '../../src/storage/retention-files';
import {retentionReport} from '../../src/storage/retention-report';
import {collectArchiveScripts} from '../../src/storage/retention-scripts';
const policy={protectNewest:1,familyBatch:100,artifactBatch:100},now=100*retentionDay;
async function fixture(fn:(s:Store,root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-stage-c-')),s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);s.digests=false;try{await fn(s,root);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}}
async function seed(s:Store,id:string,output='x'.repeat(100000)){
 const source='return 1;'+ ' '.repeat(150000),ref=await s.artifact(id,{ok:true,output});
 s.transaction(()=>{s.reference(id,ref);s.db.query('INSERT INTO runs(id,identity,snapshot,state,calls,attempts) VALUES(?,?,?,?,1,1)').run(id,'identity-'+id,JSON.stringify({source,origin:'lead',workspace:s.project,policy:{},args:{}}),'succeeded');s.db.query('INSERT INTO proposal_revisions VALUES(?,1,?,?)').run(id,id,'identity-'+id);s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run(id,'op','{}','attempt-'+id,'child-'+id,'input','settled',ref.hash,ref.bytes,1,1);s.db.query('INSERT INTO attempts VALUES(?,?,0,?,?,?,1,1)').run('attempt-'+id,id,'child-'+id,'input','settled');s.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery-'+id,id,'accepted',ref.hash,ref.bytes);s.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery-'+id,'large'.repeat(40000));recordSettlement(s,id,1);});return ref;
}
test('archive releases obsolete owner refs atomically and GC preserves shared, reserved and registered roots',()=>fixture(async s=>{
 const a=await seed(s,'a'),b=await seed(s,'b');expect(a.hash).toBe(b.hash);
 const first=runRetentionMaintenance(s,policy,()=>now,['a']);expect(first.familiesArchived).toBe(1);expect(artifactProtected(s,a.hash)).toBe(true);expect(await s.readArtifact(a)).toBeDefined();
 const second=runRetentionMaintenance(s,policy,()=>now,['b']);expect(second.familiesArchived).toBe(1);expect('artifacts' in second&&second.artifacts?.filesDeleted).toBe(1);await expect(readFile(join(s.root,'artifacts',a.hash))).rejects.toThrow();
 const reserved=await s.artifact('pending',{ok:true,output:'reserved'});runRetentionMaintenance(s,policy,()=>now);expect(await s.readArtifact(reserved)).toBeDefined();
 const semantic=await s.artifact('semantic',{ok:true,output:'proof'});s.transaction(()=>{s.reference('semantic',semantic);s.db.query("INSERT INTO run_archives VALUES('semantic',?)").run(JSON.stringify({sourceHash:'identifier',identity:'identifier'}));s.db.query("INSERT INTO roadmaps VALUES('proof',1,?)").run(JSON.stringify({accepted:true,evidence:{summary:'self-contained proof',checks:[]},unknownArtifact:semantic.hash}));s.reference('live-proof-owner',semantic);releaseArchiveReferences(s,'semantic');});expect(artifactProtected(s,semantic.hash)).toBe(true);expect(s.db.query("SELECT 1 FROM artifact_refs WHERE run_id='semantic'").get()).toBeNull();s.transaction(()=>s.db.query("DELETE FROM artifact_refs WHERE run_id='live-proof-owner'").run());expect(artifactProtected(s,semantic.hash)).toBe(false);runRetentionMaintenance(s,policy,()=>now);expect(s.db.query("SELECT payload FROM roadmaps WHERE id='proof'").get()).toEqual({payload:JSON.stringify({accepted:true,evidence:{summary:'self-contained proof',checks:[]},unknownArtifact:semantic.hash})});
}));
test('direct blob pointers protect missing-owner refs and old Stage B archives become collectible without duplicate audit',()=>fixture(async s=>{
 const ref=await seed(s,'old');runRetentionMaintenance(s,policy,()=>now,['old']);
 // Simulate Stage B retained reference and safe orphan publication after archive.
 await writeFile(join(s.root,'artifacts',ref.hash),JSON.stringify({ok:true,output:'x'.repeat(100000)}));s.transaction(()=>s.reference('old',ref));const audit=s.db.query('SELECT * FROM retention_audit').all();runRetentionMaintenance(s,policy,()=>now,['old']);expect(s.db.query('SELECT * FROM retention_audit').all()).toEqual(audit);expect(artifactProtected(s,ref.hash)).toBe(false);
 for(const table of ['host_calls','attempt_results','completion_deliveries']){
  const r=await s.artifact('pointer',{table});s.transaction(()=>{s.db.query('DELETE FROM artifact_reservations').run();if(table==='host_calls')s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run('pointer','op','{}','at','child','input','settled',r.hash,r.bytes,1,1);else if(table==='attempt_results')s.db.query('INSERT INTO attempt_results VALUES(?,?,?,?)').run('at','pointer',r.hash,r.bytes);else s.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery','pointer','accepted',r.hash,r.bytes);});s.transaction(()=>{s.reference('pointer',r);s.db.query("INSERT OR IGNORE INTO run_archives VALUES('pointer','{}')").run();releaseArchiveReferences(s,'pointer');});expect(s.db.query("SELECT 1 FROM artifact_refs WHERE run_id='pointer' AND hash=?").get(r.hash)).toBeDefined();expect(artifactProtected(s,r.hash)).toBe(true);runRetentionMaintenance(s,policy,()=>now);expect(await s.readArtifact(r)).toBeDefined();
 }
}));
test('bounded cursor, malicious entries, missing files, interrupted sweeps and publication/read exclusion',()=>fixture(async(s,root)=>{
 const outside=join(root,'outside');await writeFile(outside,'keep');await symlink(outside,join(s.root,'artifacts','a'.repeat(64)));await writeFile(join(s.root,'artifacts','.owned-'+ 'b'.repeat(64)+'.tmp'),'keep');await mkdir(join(s.root,'artifacts','c'.repeat(64)));for(let i=0;i<5;i++)await writeFile(join(s.root,'artifacts',bytesHash(String(i))),String(i));
 let deleted=0;for(let i=0;i<15;i++){const result=runRetentionMaintenance(s,{...policy,artifactBatch:1},()=>now);if('artifacts' in result)deleted+=result.artifacts?.filesDeleted??0;}expect(deleted).toBe(5);expect(await readFile(outside,'utf8')).toBe('keep');expect(await readFile(join(s.root,'artifacts','.owned-'+ 'b'.repeat(64)+'.tmp'),'utf8')).toBe('keep');
 const publication=s.artifact('pending',{ok:true});expect(()=>runRetentionMaintenance(s,policy,()=>now)).toThrow('RETENTION_BUSY');expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_BUSY');const ref=await publication;
 const reader=s.readArtifact(ref);expect(()=>runRetentionMaintenance(s,policy,()=>now)).toThrow('RETENTION_BUSY');await reader;
 await s.withRetentionRead(async()=>expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_BUSY'));
 s.db.exec('BEGIN');try{expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_OPEN_TRANSACTION');}finally{s.db.exec('ROLLBACK');}
}));
test('explicit compaction refuses all recoverable records and reservations, is independent of policy off, preserves history and measures real shrink',()=>fixture(async s=>{
 const refs=[];for(let i=0;i<8;i++)refs.push(await seed(s,'r'+i,'x'.repeat(100000)+i));
 const before=await stat(join(s.root,'journal.sqlite'));let logical=0,fileBytes=0;
 for(let i=0;i<8;i++){const result=runRetentionMaintenance(s,policy,()=>now,['r'+i]);logical+=result.archiveLogicalBytesFreed;if('artifacts' in result)fileBytes+=result.artifacts?.bytesDeleted??0;}
 expect(()=>compactRetention(s,()=>true)).toThrow('RETENTION_RUNTIME_BUSY');
 for(const state of ['running','recovering','paused','awaiting_approval','unknown']){s.db.query('UPDATE runs SET state=? WHERE id=?').run(state,'r0');expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_RUNTIME_BUSY');}s.db.query("UPDATE runs SET state='succeeded' WHERE id='r0'").run();
 const pending=await s.artifact('pending',{value:'pending'});expect(()=>compactRetention(s,()=>false)).toThrow('RETENTION_PENDING_PUBLICATION');s.transaction(()=>s.reference('pending',pending));
 const history=s.db.query('SELECT * FROM run_archives').all(),result=compactRetention(s,()=>false);expect(result.exitCode).toBe(0);expect(result.reclaimedBytes).toBeGreaterThan(1000000);expect(s.db.query('SELECT * FROM run_archives').all()).toEqual(history);expect(logical).toBeGreaterThan(2000000);expect(fileBytes).toBeGreaterThan(800000);
 console.log('STAGE_C_MEASUREMENT',JSON.stringify({logicalBytesFreed:logical,artifactBytesDeleted:fileBytes,dbBefore:before.size,dbAfter:result.after.dbBytes,dbReclaimed:result.reclaimedBytes}));
}));
test('over-capacity retention is non-growing while ordinary writes still refuse; rollback leaves replay intact',()=>fixture(async s=>{
 await seed(s,'old');const pages=(s.db.query('PRAGMA page_count').get() as {page_count:number}).page_count;
 s.limits.project=2097152; // Existing prefilled journal can exceed a newly reduced policy.
 s.db.exec('PRAGMA max_page_count=100000');s.db.exec('CREATE TABLE bulk(payload TEXT)');s.db.query('INSERT INTO bulk VALUES(?)').run('x'.repeat(3000000));
 expect(()=>s.transaction(()=>s.db.query('INSERT INTO bulk VALUES(?)').run('growth'))).toThrow();
 const baseline=(s.db.query('PRAGMA page_count').get() as {page_count:number}).page_count;
 const result=runRetentionMaintenance(s,policy,()=>now,['old']);expect(result.familiesArchived).toBe(1);expect((s.db.query('PRAGMA page_count').get() as {page_count:number}).page_count).toBeLessThanOrEqual(baseline);expect(pages).toBeGreaterThan(0);
}));
test('saved generated scripts delete only exact digest and store directory; edited and external files survive',()=>fixture(async(s,root)=>{
 const ids=[randomUUID(),randomUUID(),randomUUID()];await mkdir(join(s.root,'runs'),{mode:0o700});
 for(let i=0;i<3;i++){const id=ids[i]!,path=join(i===2?root:join(s.root,'runs'),id+'-workflow.js');await writeFile(path,i===1?'edited':'source');s.db.query('INSERT INTO run_archives VALUES(?,?)').run(id,JSON.stringify({scriptPath:path,sourceHash:bytesHash('source')}));}
 const result=collectArchiveScripts(s,100);expect(result.filesDeleted).toBe(1);expect(result.skippedReasons).toContainEqual({reason:'SCRIPT_EDITED',count:1});expect(result.skippedReasons).toContainEqual({reason:'SCRIPT_OUTSIDE_STORE_OR_UNKNOWN',count:1});expect(await readFile(join(s.root,'runs',ids[1]+'-workflow.js'),'utf8')).toBe('edited');
}));
test('stale owner refuses GC and archive rollback never releases refs or files',()=>fixture(async s=>{
 const ref=await seed(s,'rollback');const original=s.db.exec.bind(s.db);let failed=false;
 s.db.exec=((sql:string)=>{if(sql==='COMMIT'&&!failed){failed=true;throw Error('COMMIT_INJECTED');}return original(sql);}) as typeof s.db.exec;
 expect(()=>runRetentionMaintenance(s,policy,()=>now,['rollback'])).toThrow('COMMIT_INJECTED');s.db.exec=original;expect(s.calls('rollback')).toHaveLength(1);expect(artifactProtected(s,ref.hash)).toBe(true);expect(await s.readArtifact(ref)).toBeDefined();
 const owner=s.assertOwner();s.db.query('UPDATE owners SET epoch=epoch+1').run();expect(()=>runRetentionMaintenance(s,policy,()=>now)).toThrow('STALE_OWNER');s.db.query('UPDATE owners SET epoch=?').run(owner.epoch);
}));
test('configured lower capacity admits bounded cleanup, compact, then normal writes without quota bypass',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-capacity-retention-'));let s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);s.digests=false;
 try{
  for(let i=0;i<8;i++)await seed(s,'quota-'+i,'x'.repeat(100000)+i);
  s.transaction(()=>s.db.query("INSERT INTO roadmaps VALUES('keep',1,'{\"accepted\":true}')").run());s.release();s.close();
  s=await Store.open(root,join(root,'data'),{project:2097152});s.acquire();new ControlService(s,{} as never);s.digests=false;
  expect(()=>s.transaction(()=>s.db.query("INSERT INTO roadmaps VALUES('blocked',1,?)").run('x'.repeat(1000000)))).toThrow();
  for(let i=0;i<8;i++)expect(s.retention({...policy,familyBatch:1},()=>now,['quota-'+i]).familiesArchived).toBe(1);
  const result=compactRetention(s,()=>false);expect(result.reclaimedBytes).toBeGreaterThan(1000000);
  s.transaction(()=>s.db.query("INSERT INTO roadmaps VALUES('ordinary',1,'{}')").run());expect(s.db.query('SELECT COUNT(*) AS n FROM run_archives').get()).toEqual({n:8});expect(s.db.query("SELECT payload FROM roadmaps WHERE id='keep'").get()).toEqual({payload:'{"accepted":true}'});
  expect(()=>s.transaction(()=>s.db.query("INSERT INTO roadmaps VALUES('still-blocked',1,?)").run('x'.repeat(3000000)))).toThrow();expect(s.db.query("SELECT 1 FROM roadmaps WHERE id='still-blocked'").get()).toBeNull();expect(s.limits.project).toBe(2097152);
 }finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
});
test('report never changes DB or files, has genuine bounded orphan estimates and no payload data',()=>fixture(async s=>{
 const hash=bytesHash('secret');await writeFile(join(s.root,'artifacts',hash),'secret');const before=await readFile(join(s.root,'journal.sqlite'));const result=await retentionReport(s);expect(result.artifacts.candidateFiles).toBe(1);expect(result.artifacts.candidateBytes).toBe(6);expect(JSON.stringify(result)).not.toContain('secret');expect(await readFile(join(s.root,'journal.sqlite'))).toEqual(before);expect(await readFile(join(s.root,'artifacts',hash),'utf8')).toBe('secret');
}));
