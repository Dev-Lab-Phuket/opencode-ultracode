import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {RoadmapStore} from '../../src/roadmap/store';
import {roadmapCheckpoint} from '../../src/roadmap/checkpoint';
import {envelopeProblem} from '../../src/roadmap/envelope';
import {Controller} from '../../src/supervisor/controller';
import {deliveryText,flushDigests} from '../../src/storage/digests';

// Regression (Shakely): leads returned acceptance as {criterion,evidence,passed} objects and checks with outputExcerpt.
// Every receipt was rejected as a bare ROADMAP_TEXT that never reached the lead, so it created a second roadmap.
const shakely={summary:'docs untracked',acceptance:[{criterion:'git ls-files docs is empty',evidence:'0 lines',passed:true},{criterion:'Backup matches',evidence:'82 files',passed:true}],checks:[{command:'git ls-files docs',exitCode:0,outputExcerpt:'0 lines'},{command:'diff -r docs backup',exitCode:0,outputExcerpt:''}]};
const criteria=['git ls-files docs is empty','Backup matches'];
async function fixture(fn:(s:Store,r:RoadmapStore,root:string)=>void|Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-roadmap-envelope-')),s=await Store.open(root,join(root,'data'));s.acquire();
 try{await fn(s,new RoadmapStore(s),root);}finally{s.release();s.close();await rm(root,{recursive:true,force:true});}
}
const plan=(r:RoadmapStore)=>r.create({roadmapId:'plan',title:'Shakely v1',specRef:'spec.md',reason:'Approved',milestones:[{id:'m0',title:'Untrack docs',goal:'Untrack docs',acceptance:criteria,dependsOn:[]}]});

test('criterion objects and extra check fields are accepted as manual verification evidence',()=>fixture((s,r)=>{
 plan(r);
 const value=r.milestoneUpdate({roadmapId:'plan',milestoneId:'m0',expectedRevision:1,reason:'Verify',patch:{status:'verified',evidence:[{kind:'verification_passed',...shakely}]}});
 const m=value.milestones[0]!;expect(m.status).toBe('verified');
 expect(m.evidence.at(-1)).toMatchObject({acceptance:criteria,checks:[{command:'git ls-files docs',exitCode:0},{command:'diff -r docs backup',exitCode:0}]});
 expect(JSON.stringify(m.evidence)).not.toContain('outputExcerpt');
}));

test('a criterion reported as failed never verifies, and errors name the field and expected format',()=>fixture((s,r)=>{
 plan(r);
 const failed={...shakely,acceptance:[shakely.acceptance[0],{...shakely.acceptance[1],passed:false}]};
 expect(()=>r.milestoneUpdate({roadmapId:'plan',milestoneId:'m0',expectedRevision:1,reason:'Verify',patch:{status:'verified',evidence:[{kind:'verification_passed',...failed}]}})).toThrow('evidence.acceptance[1] reports passed:false');
 expect(()=>r.milestoneUpdate({roadmapId:'plan',milestoneId:'m0',expectedRevision:1,reason:'Verify',patch:{evidence:[{kind:'verification_passed',...shakely,acceptance:[42]}]}})).toThrow(/evidence\.acceptance\[0\] must be a string; got number\. Expected \{summary/);
 expect(()=>r.milestoneUpdate({roadmapId:'plan',milestoneId:'m0',expectedRevision:1,reason:'Verify',patch:{evidence:[{kind:'verification_passed',...shakely,checks:[{command:'x'}]}]}})).toThrow('evidence.checks[0].exitCode must be an integer');
 expect(()=>r.milestoneUpdate({roadmapId:'plan',milestoneId:'m0',expectedRevision:1,reason:'Verify',patch:{evidence:[{kind:'verification_passed',...shakely,output:'x'}]}})).toThrow('ROADMAP_FIELD: unknown field output; allowed: kind, summary');
}));

test('envelopeProblem accepts the Shakely shape and reports coverage gaps and bad shapes precisely',()=>{
 expect(envelopeProblem(shakely,criteria)).toBeUndefined();
 expect(envelopeProblem({...shakely,acceptance:['git ls-files docs is empty']},criteria)).toContain('Missing: "Backup matches"');
 expect(envelopeProblem({...shakely,acceptance:[...criteria,'Extra']},criteria)).toContain('Not milestone criteria: "Extra"');
 expect(envelopeProblem({...shakely,checks:'passed'})).toContain('checks must be a non-empty array');
 expect(envelopeProblem({...shakely,acceptance:[{evidence:'no criterion'}]})).toContain('acceptance[0] must be a string or {criterion:string}');
 expect(envelopeProblem({...shakely,notes:'x'})).toContain('unknown field notes');
});

test('a bound run with a rejected envelope leads its completion text with the rejection, ahead of failing checks',()=>fixture(async(s,r,root)=>{
 plan(r);s.transaction(()=>{s.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('run-m0','h',JSON.stringify({workspace:root,policy:{},args:{},baseline:{}}),'succeeded');s.db.query('INSERT INTO roadmap_runs VALUES(?,?,?)').run('run-m0','plan','m0');});
 const value={roadmapVerification:{...shakely,checks:[{command:'git ls-files docs',exitCode:1}]}};
 await new Controller(s,{} as never).prepareDelivery('run-m0',value,'succeeded');
 const row=s.db.query('SELECT id FROM completion_deliveries WHERE run_id=?').get('run-m0') as {id:string},text=deliveryText(s,row.id)!;
 expect(text.startsWith('## Roadmap verification rejected')).toBe(true);expect(text).toContain('ROADMAP_COMPLETION_FAILED_CHECKS: "git ls-files docs" exited 1');
 expect(text.indexOf('## Failing checks')).toBeGreaterThan(text.indexOf('## Roadmap verification rejected'));
 await flushDigests(s);

}));
test('the completion checkpoint tells the lead why a bound roadmapVerification was rejected',()=>fixture((s,r)=>{
 plan(r);s.transaction(()=>s.db.query('INSERT INTO roadmap_runs VALUES(?,?,?)').run('run-m0','plan','m0'));
 const bad={...shakely,acceptance:[{criterion:'git ls-files docs is empty'}]};
 const text=roadmapCheckpoint(s,'lead',{runId:'run-m0',succeeded:true,verified:true,envelope:bad});
 expect(text).toContain('## Roadmap verification rejected');expect(text).toContain('milestone m0');expect(text).toContain('Missing: "Backup matches"');expect(text).toContain('Do not create a new roadmap');
 r.select('lead','plan');
 const selected=roadmapCheckpoint(s,'lead',{runId:'run-m0',succeeded:true,verified:true,envelope:bad});
 expect(selected).toContain('## Roadmap verification rejected');expect(selected).toContain('implemented but not verified: m0.');
 expect(roadmapCheckpoint(s,'lead',{runId:'run-m0',succeeded:true,verified:true,envelope:shakely})).toBe('');
 // Failed checks settle the milestone (unstable), so it is named as rejected but not as awaiting verification.
 const failing=roadmapCheckpoint(s,'lead',{runId:'run-m0',succeeded:true,verified:true,envelope:{...shakely,checks:[{command:'git ls-files docs',exitCode:1}]}});
 expect(failing).toContain('ROADMAP_COMPLETION_FAILED_CHECKS: "git ls-files docs" exited 1');expect(failing).not.toContain('not verified: m0.');
}));
