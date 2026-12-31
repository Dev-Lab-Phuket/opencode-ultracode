import {test,expect} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {archivedRun} from '../../src/storage/archives';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
import {compactRetention} from '../../src/storage/retention-compact';
import {recordSettlement,retentionDay,runRetentionMaintenance} from '../../src/storage/retention-store';
const now=100*retentionDay,policy={protectNewest:1,familyBatch:100};
function finished(s:Store,id:string,state='succeeded',delivered=true){
 s.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'identity-'+id,JSON.stringify({source:'return 1;',origin:'lead',workspace:s.project,policy:{}}),state);
 s.db.query('INSERT INTO proposal_revisions VALUES(?,1,?,?)').run(id,id,'identity-'+id);
 if(delivered)s.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery-'+id,id,'accepted','0'.repeat(64),1);
 recordSettlement(s,id,1);
}
/** A real workflow run whose native adapter stays pending until released. */
async function withActiveRun(fn:(s:Store,c:ControlService,id:string,finish:()=>Promise<void>)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-retention-active-')),s=await Store.open(root,join(root,'data'));s.acquire();s.digests=false;
 let open!:()=>void;const gate=new Promise<void>(resolve=>{open=resolve;});
 const c=new ControlService(s,{adapter:async()=>{await gate;throw Error('ADAPTER_RELEASED');},delivery:()=>({inspect:async()=>'absent',send:async()=>'accepted'})} as never);
 finished(s,'active','awaiting_approval',false);s.db.query("INSERT INTO workflow_approvals VALUES('active','identity-active')").run();
 try{c.resumeUnowned();expect(c.isActive('active')).toBe(true);await fn(s,c,'active',async()=>{open();await c.wait('active');});}
 finally{open();await c.wait('active');s.release();s.close();await rm(root,{recursive:true,force:true});}
}
test('scheduled retention archives old workflows while another workflow is running',()=>withActiveRun(async(s,c,id)=>{
 finished(s,'old');finished(s,'newest');const scheduler=new RetentionScheduler(s,policy,()=>now);
 for(let i=0;i<5&&!archivedRun(s,'old');i++){await scheduler.tick();expect(scheduler.status.lastError).toBeUndefined();}
 expect(archivedRun(s,'old')).not.toBeNull();expect(archivedRun(s,id)).toBeNull();expect(c.isActive(id)).toBe(true);await scheduler.close();
}));
test('a run that settled but is still being finalized is never archived, even when named explicitly',()=>withActiveRun(async(s,_c,id,finish)=>{
 finished(s,'newest');s.db.query("UPDATE runs SET state='failed' WHERE id=?").run(id);recordSettlement(s,id,1);
 const held=runRetentionMaintenance(s,policy,()=>now,[id]);expect(held.familiesArchived).toBe(0);expect(held.skippedReasons.map(skip=>skip.reason)).toContain('RUN_ACTIVE');expect(archivedRun(s,id)).toBeNull();
 await finish();expect(s.db.query('SELECT state FROM completion_deliveries WHERE run_id=?').get(id)).toEqual({state:'accepted'});
 expect(runRetentionMaintenance(s,policy,()=>now,[id]).familiesArchived).toBe(1);
}));
test('an exhausted time budget still advances one run and one workflow per step, and the sweep completes',()=>withActiveRun(async s=>{
 for(const id of ['a','b','c','newest'])finished(s,id);const step=()=>runRetentionMaintenance(s,policy,()=>now,undefined,0);
 const first=step();expect(first.scanned).toBe(1);expect(first.continuation).toBe(true);
 for(let steps=1;step().continuation;steps++)expect(steps).toBeLessThan(10);
 for(const id of ['a','b','c'])expect(archivedRun(s,id)).not.toBeNull();expect(archivedRun(s,'newest')).toBeNull();
 for(const id of ['d','e'])finished(s,id);
 expect(runRetentionMaintenance(s,policy,()=>now,['d','e'],0).familiesArchived).toBe(2);
}));
test('compact still refuses while a workflow is running',()=>withActiveRun(async(s,c)=>{
 expect(()=>compactRetention(s,()=>c.activeRuns().length>0)).toThrow('RETENTION_RUNTIME_BUSY');
}));
