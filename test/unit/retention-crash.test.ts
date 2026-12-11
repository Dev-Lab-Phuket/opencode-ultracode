import {test,expect} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store,bytesHash} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {retentionFaults} from '../../src/storage/retention-faults';
for(const point of ['after-commit','after-unlink'])test('SIGKILL '+point+' preserves archive, roadmap, child ownership and reserved refs on restart',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-crash-'));let s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);s.digests=false;
 try{
  const reserved=await s.artifact('live',{ok:true}),shared=await s.artifact('crash',{ok:true,output:'accepted completion'});s.transaction(()=>{s.reference('crash',shared);s.reference('other-live',shared);s.db.query("INSERT INTO completion_deliveries VALUES('accepted','crash','accepted',?,?)").run(shared.hash,shared.bytes);s.db.query("INSERT INTO delivery_texts VALUES('accepted','accepted completion')").run();});const orphan=bytesHash('orphan');await writeFile(join(s.root,'artifacts',orphan),'orphan');
  s.transaction(()=>{s.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('crash','i',?,'succeeded')").run(JSON.stringify({origin:'lead',workspace:root,source:'return 1;'}));s.db.query("INSERT INTO proposal_revisions VALUES('crash',1,'crash','i')").run();s.db.query("INSERT INTO retention_runs(run_id,settled_at) VALUES('crash',1)").run();s.db.query("INSERT INTO owned_sessions VALUES('child','crash')").run();s.db.query("INSERT INTO roadmaps VALUES('proof',1,?)").run(JSON.stringify({accepted:true,hash:reserved.hash}));});
  s.release();s.close();const child=spawnSync(process.execPath,[join(import.meta.dir,'../fixtures/retention-crash.ts'),root,point],{encoding:'utf8',timeout:15000});expect(child.signal).toBe('SIGKILL');
  s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);s.digests=false;
  const archive=s.db.query("SELECT payload FROM run_archives WHERE run_id='crash'").get() as {payload:string};expect(JSON.parse(archive.payload)).toMatchObject({delivery:'accepted',state:'succeeded',replayAvailable:false});expect(s.db.query("SELECT 1 FROM completion_deliveries WHERE run_id='crash'").get()).toBeNull();expect(s.db.query("SELECT run_id FROM artifact_refs WHERE hash=?").all(shared.hash)).toEqual([{run_id:'other-live'}]);expect(await s.readArtifact(shared)).toEqual({ok:true,output:'accepted completion'});expect(s.db.query("SELECT * FROM owned_sessions WHERE session_id='child'").get()).toBeDefined();expect(s.db.query("SELECT payload FROM roadmaps WHERE id='proof'").get()).toEqual({payload:JSON.stringify({accepted:true,hash:reserved.hash})});expect(await s.readArtifact(reserved)).toEqual({ok:true});
  let deleted=0;for(let i=0;i<5;i++){const result=s.retention({artifactBatch:1},()=>100*86400000);deleted+=result.artifacts.filesDeleted;}
  expect(deleted).toBe(point==='after-commit'?1:0);await expect(readFile(join(s.root,'artifacts',orphan))).rejects.toThrow();expect(await s.readArtifact(reserved)).toEqual({ok:true});
 }finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
});
test('unlink error reports zero deletion and retries safely on a later sweep',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-error-')),s=await Store.open(root,join(root,'data'));s.acquire();new ControlService(s,{} as never);
 try{const hash=bytesHash('orphan');await writeFile(join(s.root,'artifacts',hash),'orphan');retentionFaults.set(s,point=>{if(point==='before-unlink')throw Error('UNLINK_INJECTED');});const failed=s.retention({},()=>1000);expect(failed.artifacts.filesDeleted).toBe(0);expect(failed.artifacts.failures).toBe(1);expect(failed.continuation).toBe(false);expect(await readFile(join(s.root,'artifacts',hash),'utf8')).toBe('orphan');retentionFaults.delete(s);expect(s.retention({},()=>2000).artifacts.filesDeleted).toBe(1);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
});
