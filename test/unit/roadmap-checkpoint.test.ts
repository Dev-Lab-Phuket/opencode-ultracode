import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {RoadmapStore} from '../../src/roadmap/store';
import {roadmapCheckpoint,untrackedLaunchNotice} from '../../src/roadmap/checkpoint';

const milestone=(id:string)=>({id,title:id,goal:'Deliver '+id,acceptance:['Works'],dependsOn:[]});
async function fixture(fn:(s:Store,r:RoadmapStore)=>void){
 const root=await mkdtemp(join(tmpdir(),'uc-roadmap-checkpoint-')),s=await Store.open(root,join(root,'data'));s.acquire();
 try{fn(s,new RoadmapStore(s));}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
}
const bind=(s:Store,runId:string,milestoneId:string)=>s.transaction(()=>s.db.query('INSERT INTO roadmap_runs VALUES(?,?,?)').run(runId,'plan',milestoneId));
const setStatus=(r:RoadmapStore,s:Store,statuses:Record<string,string>)=>s.transaction(()=>{const value=r.get('plan');for(const m of value.milestones)if(statuses[m.id])m.status=statuses[m.id] as never;s.db.query('UPDATE roadmaps SET payload=? WHERE id=?').run(JSON.stringify(value),'plan');});

test('checkpoint names implemented-but-unverified milestones of the selected roadmap only',()=>fixture((s,r)=>{
 r.create({roadmapId:'plan',title:'Reporting',specRef:'spec.md',reason:'Approved',milestones:['r07','r08','r09'].map(milestone)});
 expect(roadmapCheckpoint(s,'lead')).toBe('');expect(untrackedLaunchNotice(s,'lead')).toBe('');// No selection: silent.
 r.select('lead','plan');expect(roadmapCheckpoint(s,'lead')).toBe('');// Nothing implemented yet.
 setStatus(r,s,{r07:'verified',r08:'implemented'});
 const text=roadmapCheckpoint(s,'lead');expect(text).toContain('Roadmap "Reporting": 1 milestone is implemented but not verified: r08.');expect(text).toContain('milestone-update');expect(text).toContain('roadmapVerification');expect(text).not.toContain('r07');
 expect(roadmapCheckpoint(s,'other-session')).toBe('');
 s.roadmaps=false;expect(roadmapCheckpoint(s,'lead')).toBe('');expect(untrackedLaunchNotice(s,'lead')).toBe('');s.roadmaps=true;
}));

test('checkpoint counts the delivering run\'s own milestone before its outcome is observed, unless it verified',()=>fixture((s,r)=>{
 r.create({roadmapId:'plan',title:'Reporting',specRef:'spec.md',reason:'Approved',milestones:['r08','r09'].map(milestone)});r.select('lead','plan');
 bind(s,'run-r09','r09');setStatus(r,s,{r09:'in_progress'});
 expect(roadmapCheckpoint(s,'lead',{runId:'run-r09',succeeded:true,verified:false})).toContain('not verified: r09.');
 expect(roadmapCheckpoint(s,'lead',{runId:'run-r09',succeeded:true,verified:true})).toBe('');
 expect(roadmapCheckpoint(s,'lead',{runId:'run-r09',succeeded:false,verified:false})).toBe('');
 setStatus(r,s,{r08:'implemented'});expect(roadmapCheckpoint(s,'lead',{runId:'run-r09',succeeded:true,verified:false})).toContain('2 milestones are implemented but not verified: r08, r09.');
}));

test('launch notice names the selected roadmap and how to attach the run',()=>fixture((s,r)=>{
 r.create({roadmapId:'plan',title:'Reporting',specRef:'spec.md',reason:'Approved',milestones:[milestone('r09')]});r.select('lead','plan');
 const notice=untrackedLaunchNotice(s,'lead');expect(notice).toContain('Not tracked on roadmap "Reporting"');expect(notice).toContain('milestoneId');expect(notice).toContain('link-run');
}));

test('checkpoint includes unstable and blocked prerequisites and pending verification-first targets',()=>fixture((s,r)=>{
 r.create({roadmapId:'plan',title:'Helply',specRef:'spec.md',reason:'Verify existing first',milestones:['a1','a2'].map(milestone),progression:{verifyExistingFirst:['a1']}});r.select('lead','plan');
 setStatus(r,s,{a1:'unstable',a2:'blocked'});
 const text=roadmapCheckpoint(s,'lead');expect(text).toContain('a1 (unstable)');expect(text).toContain('a2 (blocked)');expect(text).toContain('Verification-first constraint: a1.');expect(text).toContain('Do not advance dependent work');
}));

test('checkpoint list is bounded',()=>fixture((s,r)=>{
 const ids=Array.from({length:15},(_,i)=>'m'+i);r.create({roadmapId:'plan',title:'Large',specRef:'spec.md',reason:'Approved',milestones:ids.map(milestone)});r.select('lead','plan');
 setStatus(r,s,Object.fromEntries(ids.map(id=>[id,'implemented'])));
 const text=roadmapCheckpoint(s,'lead');expect(text).toContain('15 milestones');expect(text).toContain('m11 and 3 more.');expect(text).not.toContain('m12,');
}));


test('checkpoint warns above 75 percent even when no milestones await verification',()=>fixture((s,r)=>{
 r.create({roadmapId:'plan',title:'Reporting',specRef:'spec.md',reason:'Approved',milestones:[milestone('r09')]});r.select('lead','plan');
 const bytes=r.get('plan').storage!.bytes,limit=s.limits.journal;
 try{s.limits.journal=Math.ceil(bytes/0.75);expect(roadmapCheckpoint(s,'lead')).toBe('');s.limits.journal=Math.ceil(bytes/0.8);const text=roadmapCheckpoint(s,'lead');expect(text).toContain('at 80% of its storage limit');expect(text).toContain('Keep evidence summaries and notes concise');expect(text).toContain('writes fail at the limit');expect(text).not.toContain('awaiting verification');expect(text).not.toContain('Do not advance');setStatus(r,s,{r09:'implemented'});expect(roadmapCheckpoint(s,'lead')).toContain('writes fail at the limit');}finally{s.limits.journal=limit;}
}));
