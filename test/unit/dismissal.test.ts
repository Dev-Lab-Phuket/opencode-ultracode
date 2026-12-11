import {expect,test} from 'bun:test';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {actionRequest} from '../../src/control/actions';
import {viewSnapshot} from '../../src/control/snapshot';
import {RoadmapStore} from '../../src/roadmap/store';

async function fixture(fn:(store:Store,service:ControlService,ctx:any,root:string)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-dismissal-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const service=new ControlService(store,{} as never),ctx:any={location:{directory:root},session:{get:async({sessionID}:any)=>({id:sessionID,...(sessionID==='desc'?{parentID:'origin'}:{}),location:{directory:sessionID==='foreign'?'/':root}})}};
 try{await fn(store,service,ctx,root);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
}
function seed(store:Store,root:string,id='run',state='failed',stable=id,revision=1){store.transaction(()=>{
 store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'hash',JSON.stringify({origin:'origin',workspace:root,source:'return 1',policy:{}}),state);
 store.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(stable,revision,id,'hash');
 store.db.query('INSERT INTO view_times VALUES(?,?,?,?)').run(id,Date.now(),Date.now(),0);store.event(id,'ExistingHistory',{keep:true});
});}
const dismiss=(ctx:any,service:ControlService,sessionID='origin')=>actionRequest(ctx,service,{sessionID,action:'dismiss',id:'run'});

test('dismissal is durable presentation metadata: idempotent, inspectable and reversible without roadmap mutations',()=>fixture(async(store,service,ctx,root)=>{
 seed(store,root);const roadmaps=new RoadmapStore(store);roadmaps.create({roadmapId:'roadmap',title:'Spec',specRef:'spec.md',reason:'Scope',milestones:[{id:'m1',title:'M1',goal:'Ship',acceptance:['Pass'],dependsOn:[]}]});store.transaction(()=>roadmaps.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'run'));roadmaps.observe('run','run','failed');
 const evidence=roadmaps.get('roadmap'),before=await service.inspect('run');expect((await viewSnapshot(ctx,service,'origin')).runs).toHaveLength(1);
 expect(await dismiss(ctx,service,'desc')).toEqual({text:'dismiss requested.'});await dismiss(ctx,service);
 expect((store.db.query('SELECT COUNT(*) AS n FROM run_dismissals').get() as any).n).toBe(1);
 expect((await viewSnapshot(ctx,service,'origin')).runs).toEqual([]);expect((await viewSnapshot(ctx,service,{scope:'all'})).runs).toEqual([]);
 expect(await service.inspect('run')).toEqual(before);expect(service.status('run').state).toBe('failed');expect(roadmaps.get('roadmap')).toEqual(evidence);
 // Open a fresh Store/ControlService over the same on-disk project journal.
 store.release();const reopened=await Store.open(root,join(root,'data'));reopened.acquire();try{
  const restored=new ControlService(reopened,{} as never);expect(restored.isDismissed('run')).toBe(true);expect((await viewSnapshot(ctx,restored,'origin')).runs).toEqual([]);expect(await restored.inspect('run')).toEqual(before);
  await actionRequest(ctx,restored,{sessionID:'origin',action:'undismiss',id:'run'});await actionRequest(ctx,restored,{sessionID:'origin',action:'undismiss',id:'run'});
  expect((await viewSnapshot(ctx,restored,'origin')).runs).toHaveLength(1);expect(new RoadmapStore(reopened).get('roadmap')).toEqual(evidence);
 }finally{reopened.release();reopened.close();}
}));

test('dismiss and undismiss preserve session, child and project authorization and store ownership',()=>fixture(async(store,service,ctx,root)=>{
 seed(store,root);for(const action of ['dismiss','undismiss']){
  await expect(actionRequest(ctx,service,{sessionID:'other',action,id:'run'})).rejects.toThrow('ACTION_SESSION_FAMILY_DENIED');
  await expect(actionRequest(ctx,service,{sessionID:'foreign',action,id:'run'})).rejects.toThrow('ACTION_PROJECT_DENIED');
 }
 expect(service.isDismissed('run')).toBe(false);
 store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run',0,'hash','{}','attempt','desc','input','prepared',null,null,null,store.owner!.epoch);
 await expect(dismiss(ctx,service,'desc')).rejects.toThrow('ACTION_OWNED_CHILD_DENIED');store.release();expect(()=>service.dismiss('run')).toThrow('OWNER_UNAVAILABLE');
}));

test('only terminal states dismiss and recovery or a new attempt cannot hide live work',()=>fixture(async(store,service,ctx,root)=>{
 seed(store,root);for(const state of ['running','paused','blocked','needs_attention','recovering','pausing','stopping','awaiting_approval','prepared','awaiting_work']){
  store.db.query('UPDATE runs SET state=? WHERE id=?').run(state,'run');await expect(dismiss(ctx,service)).rejects.toThrow('DISMISS_REQUIRES_TERMINAL');expect(service.isDismissed('run')).toBe(false);
 }
 for(const state of ['succeeded','failed','stopped','cancelled','superseded']){store.db.query('UPDATE runs SET state=? WHERE id=?').run(state,'run');await dismiss(ctx,service);expect(service.isDismissed('run')).toBe(true);service.undismiss('run');}
 store.db.query("UPDATE runs SET state='failed' WHERE id='run'").run();service.dismiss('run');store.db.query("UPDATE runs SET state='running' WHERE id='run'").run();expect(service.isDismissed('run')).toBe(false);expect((await viewSnapshot(ctx,service,'origin')).runs).toHaveLength(1);
 seed(store,root,'retry','running','run',2);expect(service.isDismissed('run')).toBe(false);expect((await viewSnapshot(ctx,service,'origin')).runs.map(r=>r.id)).toEqual(['run']);
 store.db.query("UPDATE runs SET state='failed' WHERE id='retry'").run();expect(service.isDismissed('run')).toBe(false);expect((await viewSnapshot(ctx,service,'origin')).runs).toHaveLength(1);
}));

test('additive dismissal table is recreated for existing journals and isolated per project',()=>fixture(async(store,service,ctx,root)=>{
 seed(store,root);store.db.exec('DROP TABLE run_dismissals');const migrated=await Store.open(root,join(root,'data'));try{expect(migrated.get('run').state).toBe('failed');expect(migrated.db.query('SELECT * FROM run_dismissals').all()).toEqual([]);}finally{migrated.close();}
 service.dismiss('run');const other=join(root,'other');await mkdir(other);const isolated=await Store.open(other,join(root,'data'));try{expect(isolated.db.query('SELECT * FROM run_dismissals').all()).toEqual([]);}finally{isolated.close();}
}));
