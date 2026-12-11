import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {RoadmapStore} from '../../src/roadmap/store';

async function fixture(fn:(s:Store,r:RoadmapStore,c:ControlService)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-plan-roadmap-')),s=await Store.open(root,join(root,'data'));s.acquire();
 const c=new ControlService(s,{async propose(controller,input){const id=await controller.propose({source:'return 1;',args:null,workspace:root,origin:String(input.origin??'lead'),policy:{},models:{},baseline:null});return {id,identity:s.get(id).identity,baseline:null};},async adapter(){throw Error('EXECUTION_FORBIDDEN');},delivery(){throw Error('DELIVERY_FORBIDDEN');},async baseline(){throw Error('BASELINE_FORBIDDEN');}});
 try{await fn(s,new RoadmapStore(s),c);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
}
const roadmapPlan={title:'Approved scope',specRef:'spec.md',reason:'Approved plan',milestones:[{id:'m',title:'Milestone',goal:'Real scope',acceptance:['Real check'],dependsOn:[]}]};
const explicit={...roadmapPlan,roadmapId:'explicit'};
test('launch plan creates, binds and selects atomically; retries reuse one stable binding',()=>fixture(async(s,r,c)=>{
 const first=await c.propose({origin:'lead',roadmapPlan,milestoneId:'m'}),binding=first.roadmap!;
 expect(r.list('lead').selectedRoadmapId).toBe(binding.roadmapId);expect(r.list().roadmaps).toHaveLength(1);
 const value=r.get(binding.roadmapId);expect(value.title).toBe(roadmapPlan.title);expect(value.milestones[0].runIds).toEqual([first.id]);expect(value.milestones[0].acceptance).toEqual(['Real check']);
 expect(JSON.parse((s.db.query("SELECT payload FROM run_events WHERE type='RoadmapBound'").get() as any).payload)).toMatchObject({roadmapId:value.id,milestoneId:'m',scopeKey:value.milestones[0].scopeKey});
 s.transaction(()=>s.db.query("UPDATE runs SET state='failed' WHERE id=?").run(first.id));
 const retry=await c.propose({origin:'lead'},undefined,{stable:first.id,latest:first.id});expect(retry.id).toBe(first.id);expect(retry.roadmap!.roadmapId).toBe(value.id);expect(r.list().roadmaps).toHaveLength(1);expect(r.get(value.id).milestones[0].runIds).toEqual([first.id]);
 const count=s.db.query('SELECT COUNT(*) AS n FROM runs').get();await expect(c.propose({origin:'lead',roadmapPlan,milestoneId:'m'},undefined,{stable:first.id,latest:c.resolve(first.id)})).rejects.toThrow('ROADMAP_RETRY_BINDING_MISMATCH');expect(s.db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual(count);
}));
test('invalid plans fail before proposal and transaction failure leaves no roadmap, selection or binding',()=>fixture(async(s,r,c)=>{
 for(const input of [{roadmapPlan,milestoneId:'missing'},{roadmapPlan:{...roadmapPlan,milestones:[{...roadmapPlan.milestones[0],dependsOn:['missing']}]},milestoneId:'m'},{roadmapPlan,milestoneId:'m',roadmapId:'explicit'}])await expect(c.propose({origin:'lead',...input})).rejects.toThrow('ROADMAP_');
 expect(c.runs()).toEqual([]);expect(r.list().roadmaps).toEqual([]);
 const select=RoadmapStore.prototype.select;RoadmapStore.prototype.select=()=>{throw Error('SELECTION_REJECTED');};
 try{await expect(c.propose({origin:'lead',roadmapPlan,milestoneId:'m'})).rejects.toThrow('SELECTION_REJECTED');}finally{RoadmapStore.prototype.select=select;}
 expect(r.list().roadmaps).toEqual([]);expect(r.list('lead').selectedRoadmapId).toBeUndefined();expect(s.db.query('SELECT * FROM roadmap_runs').all()).toEqual([]);expect(s.db.query('SELECT * FROM proposal_revisions').all()).toEqual([]);
}));
test('milestone-only launch uses session selection, explicit binding preserves selection and plain launches stay untracked',()=>fixture(async(s,r,c)=>{
 r.create(explicit);r.create({...explicit,roadmapId:'other'});r.select('lead','explicit');
 await expect(c.propose({origin:'empty',milestoneId:'m'})).rejects.toThrow('ROADMAP_SELECTION_REQUIRED');expect(c.runs()).toEqual([]);
 const selected=await c.propose({origin:'lead',milestoneId:'m'});expect(selected.roadmap!.roadmapId).toBe('explicit');
 const chosen=await c.propose({origin:'lead',roadmapId:'other',milestoneId:'m'});expect(chosen.roadmap!.roadmapId).toBe('other');expect(r.list('lead').selectedRoadmapId).toBe('explicit');
 const plain=await c.propose({origin:'lead'});expect(plain.roadmap).toBeUndefined();expect(r.binding(plain.id)).toBeUndefined();expect(r.list('lead').selectedRoadmapId).toBe('explicit');expect(r.list().roadmaps).toHaveLength(2);
 s.transaction(()=>s.db.query("UPDATE runs SET state='failed' WHERE id=?").run(plain.id));const retry=await c.propose({origin:'lead'},undefined,{stable:plain.id,latest:plain.id});expect(retry.roadmap).toBeUndefined();expect(r.list().roadmaps).toHaveLength(2);
}));
test('disabled roadmaps reject explicit launch inputs and denied plan launches do not propose',()=>fixture(async(s,r,c)=>{
 s.roadmaps=false;expect((await c.propose({origin:'lead'})).roadmap).toBeUndefined();
 for(const input of [{roadmapPlan,milestoneId:'m'},{milestoneId:'m'},{roadmapId:'explicit',milestoneId:'m'}])await expect(c.propose({origin:'lead',...input})).rejects.toThrow('ROADMAPS_DISABLED');s.roadmaps=true;
 const host:any={options:{},permission:{assert:async()=>{throw Error('NATIVE_DENIED');}}};await expect(c.propose({origin:'lead',roadmapPlan,milestoneId:'m'},host)).rejects.toThrow('NATIVE_DENIED');expect(c.runs()).toHaveLength(1);expect(r.list().roadmaps).toEqual([]);
}));
test('launch plans retain regular roadmap quota and reject removed automatic provenance',()=>fixture(async(s,r,c)=>{
 for(let i=0;i<50;i++)r.create({...explicit,roadmapId:'plan-'+i});await expect(c.propose({origin:'lead',roadmapPlan,milestoneId:'m'})).rejects.toThrow('ROADMAP_COUNT_LIMIT');expect(r.list().roadmaps).toHaveLength(50);expect(r.list('lead').selectedRoadmapId).toBeUndefined();expect(s.db.query('SELECT * FROM roadmap_runs').all()).toEqual([]);
 expect(()=>r.create({...explicit,automaticRunId:'spoof'})).toThrow('ROADMAP_FIELD');
}));
