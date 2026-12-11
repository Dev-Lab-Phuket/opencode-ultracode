import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Roadmap,Evidence} from '../../src/roadmap/types';
import {roadmapSummary,milestoneDetail,roadmapListSummary,sidebarRoadmapList} from '../../src/roadmap/views';
import {roadmapRequest} from '../../src/roadmap/control';
import {Store} from '../../src/storage/store';
import {RoadmapStore} from '../../src/roadmap/store';
import {milestoneReason} from '../../src/tui/roadmap';
const evidence=(at:number):Evidence=>({kind:'note',summary:'Evidence '+at,at});
const roadmap=():Roadmap=>({id:'roadmap',title:'Spec',specRef:'spec.md',revision:4,createdAt:1,updatedAt:4,history:[],historyTotal:4,storage:{bytes:1234,limit:1048576},milestones:[{id:'one',title:'One',goal:'Deliver scope',acceptance:['Works'],dependsOn:[],status:'unstable',runIds:['a','b','c','d'],scopeKey:'scope',branch:'feature',commit:'sha',evidence:[{kind:'verification_passed',summary:'Passed',at:1,verifiedRevision:2,checks:[{command:'test',exitCode:0}]},{kind:'run_failed',summary:'Attempt failed',at:2,runId:'d',attemptId:'attempt'},{kind:'verification_failed',summary:'x'.repeat(1000),at:3,checks:[{command:'passing',exitCode:0},{command:'failing',exitCode:2}]}]}]});
test('compact get exposes counts, readiness and bounded current receipts but not plan or evidence',()=>{
 const full=roadmap(),before=JSON.stringify(full),view=roadmapSummary(full),m=view.milestones[0]!;
 expect(JSON.stringify(full)).toBe(before);expect(view.detail).toBe('summary');expect(view.historyTotal).toBe(4);expect(view).not.toHaveProperty('history');
 for(const field of ['goal','acceptance','evidence','runIds','scopeKey'])expect(m).not.toHaveProperty(field);
 expect(m.readiness).not.toHaveProperty('dependencyBlockers');expect(typeof m.readiness.implementationAllowed).toBe('boolean');expect(m.evidenceCount).toBe(3);expect(m.runCount).toBe(4);expect(m.latestRunIds).toEqual(['b','c','d']);
 expect(m.latestOutcome).toEqual({kind:'run_failed',runId:'d',attemptId:'attempt',at:2});expect(m.latestVerification?.checks).toBe(2);expect(m.latestVerification?.summary).toHaveLength(280);expect(m.latestVerification?.summary).toEndWith('…');
 expect(m.currentFailures).toHaveLength(2);expect(m.currentFailures[1]!.checks).toEqual([{command:'failing',exitCode:2}]);expect(m.currentFailures[1]!.summary).toHaveLength(280);
 full.milestones[0]!.evidence=[{kind:'verification_passed',summary:'Verified',at:5,branch:'feature',commit:'sha',verifiedRevision:4,checks:[{command:'test',exitCode:0}]}];expect(roadmapSummary(full).milestones[0]!.latestVerification).toEqual({summary:'Verified',branch:'feature',commit:'sha',verifiedRevision:4,at:5,checks:1});
});
test('milestone detail pages newest evidence chronologically with exclusive index cursors',()=>{
 const full=roadmap();full.milestones[0]!.evidence=Array.from({length:45},(_,i)=>evidence(i));
 const newest=milestoneDetail(full,'one');expect(newest.milestone.evidence.map(e=>e.at)).toEqual(Array.from({length:20},(_,i)=>i+25));expect(newest.milestone.nextBefore).toBe(25);expect(newest.milestone.evidenceTotal).toBe(45);expect(newest.milestone.goal).toBe('Deliver scope');expect(newest.milestone.acceptance).toEqual(['Works']);expect(newest.milestone.scopeKey).toBe('scope');
 const older=milestoneDetail(full,'one',newest.milestone.nextBefore,10);expect(older.milestone.evidence.map(e=>e.at)).toEqual(Array.from({length:10},(_,i)=>i+15));expect(older.milestone.nextBefore).toBe(15);
 const oldest=milestoneDetail(full,'one',15,100);expect(oldest.milestone.evidence.map(e=>e.at)).toEqual(Array.from({length:15},(_,i)=>i));expect(oldest.milestone).not.toHaveProperty('nextBefore');expect(milestoneDetail(full,'one',0).milestone.evidence).toEqual([]);
 expect(()=>milestoneDetail(full,'missing')).toThrow('ROADMAP_MILESTONE_NOT_FOUND');for(const before of [-1,1.5,'2',null,NaN])expect(()=>milestoneDetail(full,'one',before)).toThrow('ROADMAP_EVIDENCE_BEFORE');for(const limit of [0,101,1.5,'2',null])expect(()=>milestoneDetail(full,'one',undefined,limit)).toThrow('ROADMAP_EVIDENCE_LIMIT');
});
test('list excludes milestones and sidebar carries server-folded failure and verification time',()=>{
 const full=roadmap(),list={enabled:true,selectedRoadmapId:full.id,roadmaps:[full]},compact=roadmapListSummary(list),sidebar=sidebarRoadmapList(list),m=sidebar.roadmaps[0]!.milestones[0]!;
 expect(compact.roadmaps[0]).not.toHaveProperty('milestones');expect(compact.roadmaps[0]!.milestoneCount).toBe(1);expect(compact.roadmaps[0]!.statusCounts.unstable).toBe(1);expect(sidebar.selectedRoadmapId).toBe(full.id);expect(m.lastVerifiedAt).toBe(1);expect(m.runIds).toEqual(['a','b','c','d']);expect(m.currentFailures).toHaveLength(2);expect(m).not.toHaveProperty('evidence');expect(m).not.toHaveProperty('goal');expect(milestoneReason(m)).toBe('1 check failed');
});
test('large stored roadmaps stay compact through the control path and writes acknowledge one milestone',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-roadmap-views-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const r=new RoadmapStore(store),milestones=Array.from({length:50},(_,i)=>({id:'m'+i,title:'Milestone '+i,goal:'Deliver '+i,acceptance:['Works '+i],dependsOn:[]}));let full=r.create({roadmapId:'roadmap',title:'Large',specRef:'spec.md',reason:'Approved',milestones});
  for(const m of milestones)full=r.milestoneUpdate({roadmapId:full.id,milestoneId:m.id,expectedRevision:full.revision,reason:'Record bounded history',patch:{evidence:Array.from({length:10},()=>({kind:'note',summary:'x'.repeat(1000),checks:Array.from({length:5},(_,i)=>({command:'bun test suite-'+i,exitCode:0}))}))}});
  const ctx:any={location:{directory:root},options:{},session:{get:async({sessionID}:any)=>({id:sessionID,location:{directory:root}})},permission:{assert:async()=>{}}},service:any={store};
  const request=(v:Record<string,unknown>,view:'compact'|'sidebar'='compact')=>roadmapRequest(ctx,service,v,'lead',view);
  const summary:any=await request({operation:'get',roadmapId:full.id});expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(full.storage!.bytes*.1);expect(summary.milestones[0]).not.toHaveProperty('evidence');
  const ack:any=await request({operation:'milestone-update',roadmapId:full.id,milestoneId:'m0',expectedRevision:full.revision,reason:'Small note',patch:{evidence:[{kind:'note',summary:'A bounded update'}]}});expect(Buffer.byteLength(JSON.stringify(ack))).toBeLessThan(8192);expect(ack.milestone.id).toBe('m0');expect(ack).not.toHaveProperty('milestones');
  const detail:any=await request({operation:'get',roadmapId:full.id,milestoneId:'m0',limit:2});expect(detail.milestone.evidence).toHaveLength(2);expect(detail.milestone.nextBefore).toBe(9);
  await expect(request({operation:'get',roadmapId:full.id,milestoneId:'m0',before:-1})).rejects.toThrow('ROADMAP_EVIDENCE_BEFORE');await expect(request({operation:'get',roadmapId:full.id,milestoneId:'m0',limit:101})).rejects.toThrow('ROADMAP_EVIDENCE_LIMIT');
  const selected:any=await request({operation:'select',roadmapId:full.id});expect(selected.roadmaps[0]).not.toHaveProperty('milestones');const sidebar:any=await request({operation:'select',roadmapId:full.id},'sidebar');expect(sidebar.roadmaps[0].milestones[0]).toHaveProperty('currentFailures');expect(sidebar.roadmaps[0].milestones[0]).not.toHaveProperty('evidence');
  store.transaction(()=>store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('physical','hash',?,'succeeded')").run(JSON.stringify({origin:'lead'})));service.resolve=()=> 'physical';service.stableId=()=> 'stable';service.observeRoadmap=async()=>r.observe('stable','physical','succeeded');
  const linked:any=await request({operation:'link-run',roadmapId:full.id,milestoneId:'m1',runId:'stable',expectedRevision:ack.revision,reason:'Attach existing outcome'});expect(linked.milestone.id).toBe('m1');expect(linked.milestone.latestOutcome).toMatchObject({kind:'run_succeeded',runId:'stable'});expect(linked.revision).toBe(ack.revision+2);expect(linked).not.toHaveProperty('milestones');
 }finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
});
