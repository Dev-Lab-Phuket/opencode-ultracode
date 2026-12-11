import {expect,test} from 'bun:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectOwner} from '../../src/host/project-owner';
import {ControlService,type ServiceDependencies} from '../../src/control/service';
import {git} from '../../src/workspaces/git';

test('linked worktree disposal retains origin; final shutdown serializes reacquisition and recovery',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-owner-')),data=await mkdtemp(join(tmpdir(),'uc-owner-data-'));
 try{
  await git(root,'init');await git(root,'config','user.name','Fixture');await git(root,'config','user.email','fixture@example.invalid');await writeFile(join(root,'base'),'base');await git(root,'add','.');await git(root,'commit','-m','base');
  const worktree=join(data,'worktree');await git(root,'worktree','add','-b','linked',worktree);
  const origin=await projectOwner(root,data),child=await projectOwner(worktree,data);expect(child.store).toBe(origin.store);
  let closed=false;await child.dispose(async()=>{closed=true;});expect(closed).toBe(false);origin.store.assertOwner();
  const store=origin.store;const deps:ServiceDependencies={
   async propose(c){const id=await c.propose({source:'return 1;',args:null,origin:'origin',workspace:root,policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
   async adapter(){return {async create(){throw Error('NO_CHILD');},async reconcile(){return {status:'unknown'};}};},
   delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}
  };
  const service=new ControlService(store,deps),proposal=await service.propose({});
  store.transaction(()=>{store.db.query('INSERT INTO workflow_approvals VALUES(?,?)').run(proposal.id,proposal.identity);store.db.query('UPDATE runs SET state=? WHERE id=?').run('recovering',proposal.id);store.event(proposal.id,'ShutdownSuspended',{message:'fixture suspension'});});
  let finish:()=>void=()=>{};const gate=new Promise<void>(resolve=>{finish=resolve;});
  const closing=origin.dispose(async()=>{await gate;await service.close();});
  const reopening=projectOwner(root,data);finish();await closing;const next=await reopening;expect(next.store).not.toBe(store);
  const recovered=new ControlService(next.store,{...deps,async propose(){throw Error('NO_PROPOSE');}});await recovered.reconnect();await recovered.wait(proposal.id);
  expect(next.store.db.query("SELECT * FROM run_events WHERE run_id=? AND type='AutoResumed'").all(proposal.id)).toHaveLength(1);expect(next.store.get(proposal.id).state).toBe('succeeded');
  expect(recovered.status(proposal.id).restartMessage).toBe('Restart recovery requested (1)');const restart=next.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AutoResumed'").get(proposal.id) as {payload:string};expect(JSON.parse(restart.payload)).toEqual({count:1,message:'Restart recovery requested'});
  await next.dispose(()=>recovered.close());
 }finally{await rm(root,{recursive:true,force:true});await rm(data,{recursive:true,force:true});}
},15000);

test('generation pin is not consumed when a joining location holds an ownership reference',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-owner-pin-')),data=join(root,'data');
 try{
  const first=await projectOwner(root,data),pin=first.retain();let closed=0;
  await first.dispose(async()=>{throw Error('pin must retain owner');});
  // A new setup has acquired the owner but has not registered its host yet.
  const joining=await projectOwner(root,data);
  await pin.disposeIfLast(async()=>{closed++;first.store.release();first.store.close();});
  expect(closed).toBe(0);joining.store.assertOwner();
  await joining.dispose(async()=>{throw Error('generation pin was consumed by failed final-close claim');});
  await pin.disposeIfLast(async()=>{closed++;first.store.release();first.store.close();});expect(closed).toBe(1);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('another live process cannot acquire a project journal',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-exclusive-')),data=await mkdtemp(join(tmpdir(),'uc-exclusive-data-'));const owner=await projectOwner(root,data);
 try{const child=Bun.spawn([process.execPath,'test/fixtures/owner-contender.ts',root,data],{cwd:process.cwd(),stdout:'pipe',stderr:'pipe'});expect(await child.exited).toBe(0);expect(await new Response(child.stdout).text()).toContain('OWNER_ALIVE');}
 finally{await owner.dispose(async()=>{owner.store.release();owner.store.close();});await rm(root,{recursive:true,force:true});await rm(data,{recursive:true,force:true});}
});
