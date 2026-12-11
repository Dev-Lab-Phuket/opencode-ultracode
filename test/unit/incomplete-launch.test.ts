import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {Controller} from '../../src/supervisor/controller';
import {actionRequest} from '../../src/control/actions';
import {viewSnapshot} from '../../src/control/snapshot';
import {displayState,incompleteLaunchReason} from '../../src/control/display';
import {RoadmapStore} from '../../src/roadmap/store';
import {badge,controlActions,elapsed,isActive,needsAttention,progress,runDetails,sidebarRuns,themeColors,type Run} from '../../src/tui/model';

async function fixture(fn:(store:Store,service:ControlService,ctx:any,id:string)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-incomplete-')),store=await Store.open(root,join(root,'data'));store.acquire();let adapters=0;
 const service=new ControlService(store,{propose:async(controller:Controller,input:Record<string,unknown>)=>{const id=await controller.propose({workspace:root,source:'return 1;',args:null,origin:'origin',policy:{},models:{},...input} as never);return {id,identity:store.get(id).identity,baseline:null};},adapter:async()=>{adapters++;throw Error('UNEXPECTED_ADAPTER');}} as never);
 const ctx:any={location:{directory:root},session:{get:async({sessionID}:any)=>({id:sessionID,...(sessionID==='desc'?{parentID:'origin'}:{}),location:{directory:sessionID==='foreign'?'/':root}})}};
 try{const {id}=await service.propose({});await fn(store,service,ctx,id);expect(adapters).toBe(0);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
}

test('partial launch survives reconnect unchanged and stops/dismisses through authorized controls',()=>fixture(async(store,service,ctx,id)=>{
 const before=await service.inspect(id);expect(before.events.map(e=>(e as any).type)).toEqual(['RunCreated']);
 await service.reconnect();expect(await service.inspect(id)).toEqual(before);
 expect(service.status(id)).toMatchObject({state:'awaiting_approval',displayState:'incomplete',displayReason:incompleteLaunchReason,active:false,callsCount:0});
 const snapshot=(await viewSnapshot(ctx,service,'origin')).runs[0]!;expect(snapshot).toMatchObject({displayState:'incomplete',displayReason:incompleteLaunchReason,title:'Workflow'});
 expect((await viewSnapshot(ctx,service,{scope:'all'})).runs[0]!.displayState).toBe('incomplete');
 // Simulate a retained service predating optional admission presentation.
 const admission=service.workflowAdmission;Object.defineProperty(service,'workflowAdmission',{value:undefined,configurable:true});
 try{expect((await viewSnapshot(ctx,service,'origin')).runs[0]).toMatchObject({displayState:'incomplete',displayReason:incompleteLaunchReason});}finally{Object.defineProperty(service,'workflowAdmission',{value:admission,configurable:true});}
 await expect(actionRequest(ctx,service,{sessionID:'origin',action:'dismiss',id})).rejects.toThrow('DISMISS_REQUIRES_TERMINAL');
 for(const [sessionID,code] of [['other','ACTION_SESSION_FAMILY_DENIED'],['foreign','ACTION_PROJECT_DENIED']])for(const action of ['stop','dismiss'])await expect(actionRequest(ctx,service,{sessionID,action,id})).rejects.toThrow(code);
 store.db.query('INSERT INTO owned_sessions VALUES(?,?)').run('owned',id);await expect(actionRequest(ctx,service,{sessionID:'owned',action:'stop',id})).rejects.toThrow('ACTION_OWNED_CHILD_DENIED');
 await expect(actionRequest(ctx,service,{sessionID:'origin',action:'resume',id})).rejects.toThrow('RESUME_REQUIRES_PAUSED');
 await actionRequest(ctx,service,{sessionID:'desc',action:'stop',id});expect(service.status(id)).toMatchObject({state:'stopped',active:false});
 const stopped=await service.inspect(id);expect(stopped.events.slice(0,before.events.length)).toEqual(before.events);expect(stopped.events.at(-1)).toMatchObject({type:'ControlSettled',payload:JSON.stringify({action:'stop',proof:'no-dispatch-intents'})});
 await actionRequest(ctx,service,{sessionID:'origin',action:'dismiss',id});expect((await viewSnapshot(ctx,service,'origin')).runs).toEqual([]);expect(await service.inspect(id)).toEqual(stopped);
 service.undismiss(id);expect((await viewSnapshot(ctx,service,'origin')).runs[0]!.state).toBe('stopped');expect(store.calls(id)).toEqual([]);expect(store.db.query('SELECT * FROM workflow_approvals').all()).toEqual([]);
}));

test('authorized awaiting transition is runnable, and zero calls alone never means incomplete',()=>fixture(async(store,service,ctx,id)=>{
 new Controller(store,{} as never).approve(id,store.get(id).identity);
 expect(service.status(id).displayState).toBe('awaiting_approval');expect((await viewSnapshot(ctx,service,'origin')).runs[0]!.displayState).toBe('running');
 store.db.query("UPDATE runs SET state='running' WHERE id=?").run(id);expect((await viewSnapshot(ctx,service,'origin')).runs[0]!.displayState).toBe('running');
 expect(displayState('unfamiliar')).toBe('running');service.stop(id);
}));


test('missing authorization cannot claim no execution when counters, calls, attempts or prior authorization contradict it',()=>fixture(async(store,service,_ctx,id)=>{
 const unclassified=()=>{expect(service.status(id).displayState).not.toBe('incomplete');expect(service.status(id).displayReason).toBeUndefined();};
 for(const column of ['calls','attempts']){store.db.query('UPDATE runs SET '+column+'=1 WHERE id=?').run(id);unclassified();store.db.query('UPDATE runs SET '+column+'=0 WHERE id=?').run(id);}
 store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,0,'hash','{}','attempt','child','input','dispatching',null,null,null,store.owner!.epoch);unclassified();store.db.query('DELETE FROM host_calls WHERE run_id=?').run(id);
 store.db.query('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run('attempt',id,0,'child','input','unknown',store.owner!.epoch,1);unclassified();store.db.query('DELETE FROM attempts WHERE run_id=?').run(id);
 store.transaction(()=>store.event(id,'RunAuthorized',{identity:store.get(id).identity}));unclassified();
}));

test('pending authority cannot authorize or execute a record stopped during launch',()=>fixture(async(store,service,_ctx,id)=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});const approve=service.approve(id,1,{assert:async()=>gate});
 service.stop(id);release();await expect(approve).rejects.toThrow('LAUNCH_STATE');expect(store.get(id).state).toBe('stopped');expect(store.db.query('SELECT * FROM workflow_approvals').all()).toEqual([]);expect(service.isActive(id)).toBe(false);
 expect(()=>new Controller(store,{} as never).approve(id,store.get(id).identity)).toThrow('APPROVAL_MISMATCH');expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RunAuthorized'").get(id)).toBeNull();
}));


test('status and snapshot never mutate roadmap; explicit prelaunch stop observes stopped without success evidence',()=>fixture(async(store,service,ctx,id)=>{
 const roadmaps=new RoadmapStore(store);roadmaps.create({roadmapId:'partial-roadmap',title:'Spec',specRef:'spec.md',reason:'Scope',milestones:[{id:'m1',title:'M1',goal:'Ship',acceptance:['Pass'],dependsOn:[]}]});
 store.transaction(()=>roadmaps.bindRun({roadmapId:'partial-roadmap',milestoneId:'m1'},id));const before=roadmaps.get('partial-roadmap'),inspection=await service.inspect(id);
 service.status(id);await viewSnapshot(ctx,service,'origin');expect(roadmaps.get('partial-roadmap')).toEqual(before);expect(await service.inspect(id)).toEqual(inspection);
 service.stop(id);const milestone=roadmaps.get('partial-roadmap').milestones[0]!;expect(milestone.status).toBe('unstable');expect(milestone.evidence.map(e=>e.kind)).toContain('run_stopped');expect(milestone.evidence.some(e=>e.kind==='run_succeeded')).toBe(false);
 const observed=roadmaps.get('partial-roadmap');service.status(id);await viewSnapshot(ctx,service,'origin');expect(roadmaps.get('partial-roadmap')).toEqual(observed);
}));

test('incomplete cards stay visible without activity, polling eligibility, elapsed growth or runnable controls',()=>{
 const run:Run={id:'partial',title:'Workflow',state:'awaiting_approval',displayState:'incomplete',displayReason:incompleteLaunchReason,createdAt:1000,updatedAt:2000,phases:[],agents:[]};
 expect(badge(run)).toBe('○ Launch incomplete');expect(progress(run)).toMatchObject({bar:'',text:incompleteLaunchReason});expect(runDetails(run)).toContain(incompleteLaunchReason);expect(runDetails(run)).not.toContain('Discovering');expect(isActive(run)).toBe(false);expect(elapsed(run,900000)).toBe('1s');expect(elapsed(run,999999)).toBe('1s');expect(sidebarRuns([run],999999)).toEqual([run]);expect(controlActions(run)).toEqual(['stop']);
 expect(needsAttention(run)).toBe(false);expect(themeColors({text:{base:'base',muted:'muted',feedback:{error:{base:'red'}}}},run).state).toBe('muted');
 run.state='stopped';run.displayState='failed';expect(controlActions(run)).toEqual(['retry','dismiss']);
});
