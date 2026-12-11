import {expect,test} from 'bun:test';
import {resolve,join} from 'node:path';
import {Database} from 'bun:sqlite';
import {glob} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {waitFor} from '../../scripts/test-wait';

const unwrap=(v:any)=>v?.data??v;
const source='return await agent("Return text",{label:"Read",agentType:"reader"});';
const terminal=['succeeded','failed','stopped','blocked'];
const polling={timeoutMs:20000,intervalMs:50};

async function project(host:PrivateHost,...worktrees:string[]){
 async function git(...args:string[]){const p=Bun.spawn(['git','-C',host.directory,...args],{stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);}
 await git('init');await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
 for(const name of worktrees)await git('worktree','add','-b',name,join(host.directory,name));
}
function controls(host:PrivateHost){
 const location=(directory:string)=>'?location[directory]='+encodeURIComponent(directory);
 const rpc=async(directory:string,method:string,input:unknown)=>(await host.request('POST','/api/rpc/'+method+location(directory),{input}) as any).output;
 return {
  origin:async(directory:string,permissions=[{action:'*',resource:'*',effect:'allow'}])=>unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory},permissions})),
  invoke:(directory:string,origin:string,request:unknown,tool='ultracode_run')=>rpc(directory,'ultracode.control.fixture/invoke',{origin,tool,request}),
  view:(directory:string)=>rpc(directory,'ultracode.view.v1/snapshot',{scope:'all'}),
  age:async(directory:string)=>expect(await rpc(directory,'ultracode.handover.fixture/age',{})).toEqual({aged:1}),
  action:(directory:string,sessionID:string,action:string,id:string)=>rpc(directory,'ultracode.actions.v1/request',{sessionID,action,id}),
  reload:(directory:string)=>rpc(directory,'ultracode.lifecycle.fixture/reload',{}),
 };
}
async function journal(host:PrivateHost){
 const paths:string[]=[];for await(const file of glob('**/journal.sqlite',{cwd:host.root}))paths.push(join(host.root,file));
 expect(paths).toHaveLength(1);
 return <T>(read:(db:Database)=>T)=>{const db=new Database(paths[0]!,{readonly:true});try{return read(db);}finally{db.close();}};
}
const ownerEpoch=(db:Database)=>(db.query('SELECT MAX(epoch) AS n FROM owners').get() as {n:number|null}).n??0;
const attempts=(db:Database,id:string)=>db.query('SELECT id,session_id,input_id FROM attempts WHERE run_id=?').all(id);
const runs=(db:Database)=>db.query('SELECT id FROM runs').all() as {id:string}[];
async function settled(view:()=>Promise<any>,count:number){
 const snapshot=await waitFor(view,value=>value.runs.length===count&&value.runs.every((run:any)=>terminal.includes(run.state)),{...polling,label:count+' terminal workflows'});
 for(const run of snapshot.runs)expect(run,JSON.stringify(snapshot)).toMatchObject({state:'succeeded',progress:{agentsTotal:1,agentsDone:1,agentsFailed:0}});
 return snapshot.runs;
}

// Age only the version stamp: the real host takes over a live service, but both locations load the same fixture module.
test('old locations keep launching and controlling workflows across successive service handovers',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  await project(host,'other','third');
  const {directory}=host,other=join(directory,'other'),third=join(directory,'third');
  const {origin,invoke,view,age,action,reload}=controls(host);
  const main=await origin(directory);
  const denied=await origin(directory,[{action:'ultracode.launch',resource:'*',effect:'deny'}]);
  const deniedBefore=await invoke(directory,denied.id,{source});
  expect(deniedBefore.error).toBeString();
  expect(deniedBefore.text).toBeUndefined();

  provider.setMode('hold');
  expect((await invoke(directory,main.id,{source})).text).toContain('Started workflow');
  await waitFor(async()=>provider.requests,n=>n>=1,{...polling,timeoutMs:30000,label:'original agent provider request'});
  expect(provider.requests).toBe(1);
  const read=await journal(host);
  const original=read(runs);
  expect(original).toHaveLength(1);
  const id=original[0]!.id,before=read(db=>attempts(db,id));
  expect(before).toHaveLength(1);
  expect(read(ownerEpoch)).toBe(1);

  await age(directory);
  await origin(other);
  await view(other);
  await waitFor(async()=>read(ownerEpoch),epoch=>epoch===2,{...polling,label:'first takeover epoch'});
  expect(provider.requests).toBe(1);
  provider.release();provider.finishHeld();
  expect((await settled(()=>view(other),1))[0]).toMatchObject({id,restartCount:0});
  expect(provider.requests).toBe(1);
  read(db=>{
   const events=db.query('SELECT seq,owner_epoch,type,payload FROM run_events WHERE run_id=? ORDER BY seq').all(id) as {type:string}[],types=events.map(e=>e.type);
   expect(types.filter(type=>type==='ServiceHandedOver'),JSON.stringify(events).slice(0,6000)).toHaveLength(1);
   for(const type of ['AutoResumed','RestartContinuation','AgentStalled'])expect(types).not.toContain(type);
   expect(attempts(db,id)).toEqual(before);
  });

  expect((await view(directory)).runs.map((run:any)=>run.id)).toEqual([id]);
  expect(await action(directory,main.id,'dismiss',id)).toEqual({text:'dismiss requested.'});
  expect((await view(other)).runs).toEqual([]);
  const restored=await invoke(directory,main.id,{action:'undismiss',id},'ultracode_control');
  expect(restored.error).toBeUndefined();expect(JSON.parse(restored.text)).toEqual({requested:'undismiss',id});
  expect((await view(other)).runs.map((run:any)=>run.id)).toEqual([id]);
  const deniedAfter=await invoke(directory,denied.id,{source});
  expect(deniedAfter.error).toBe(deniedBefore.error);expect(deniedAfter.text).toBeUndefined();
  expect(read(runs)).toEqual(original);

  expect((await invoke(directory,main.id,{source,title:'After first takeover'})).text).toContain('Started workflow');
  await settled(()=>view(other),2);
  await age(other);
  const latest=await origin(third);
  await view(third);
  await waitFor(async()=>read(ownerEpoch),epoch=>epoch===3,{...polling,label:'second takeover epoch'});
  expect((await invoke(directory,main.id,{source,title:'After second takeover'})).text).toContain('Started workflow');
  await settled(()=>view(third),3);

  // Disposing the original location's registration does not invalidate the current owner.
  expect(await reload(directory)).toEqual({loaded:true});
  expect(read(ownerEpoch)).toBe(3);
  expect((await invoke(third,latest.id,{source,title:'Current location after old reload'})).text).toContain('Started workflow');
  await settled(()=>view(third),4);
  const final=read(runs);expect(final).toHaveLength(4);
  for(const run of final)expect(read(db=>attempts(db,run.id))).toHaveLength(1);
  expect(read(db=>attempts(db,id))).toEqual(before);
  expect(provider.requests).toBe(4);
 }finally{await host.close();provider.close();}
},120000);

test('a pending native launch approval survives deferred service handover',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  await project(host,'other');
  const {directory}=host,other=join(directory,'other');
  const {origin,invoke,view,age}=controls(host);
  const main=await origin(directory,[{action:'ultracode.launch',resource:'*',effect:'ask'}]);
  expect((await view(directory)).runs).toEqual([]);
  const read=await journal(host),permission='/api/session/'+main.id+'/permission';
  const pending=async()=>unwrap(await host.request('GET',permission)) as {id:string;resources:string[]}[];
  let finished=false;
  const launching:Promise<{text?:string;error?:string}>=invoke(directory,main.id,{source}).catch(error=>({error:String(error)})).finally(()=>{finished=true;});
  const asks=await waitFor(pending,value=>value.length>0||finished,{...polling,timeoutMs:5000,label:'original native launch permission'});
  expect(asks).toHaveLength(1);
  const [ask]=asks;expect(ask!.resources).toEqual(['ultracode_run']);
  expect(read(runs)).toEqual([]);

  await age(directory);
  await origin(other);
  // A busy request pins the original owner, but the joining location still serves requests.
  expect((await view(other)).runs).toEqual([]);
  expect(read(ownerEpoch)).toBe(1);
  expect(finished).toBe(false);
  expect(await pending()).toEqual(asks);
  expect(provider.requests).toBe(0);

  await host.request('POST',permission+'/'+ask!.id+'/reply',{decision:'once'});
  const launched=await launching;
  expect(launched.error).toBeUndefined();expect(launched.text).toContain('Started workflow');
  expect(await pending()).toEqual([]);
  await waitFor(async()=>read(ownerEpoch),epoch=>epoch===2,{...polling,label:'deferred takeover after approval'});
  const [run]=await settled(()=>view(other),1);
  expect(run).toMatchObject({originSessionID:main.id,restartCount:0});
  read(db=>{
   expect(runs(db)).toEqual([{id:run.id}]);
   expect(db.query('SELECT run_id FROM workflow_approvals').all()).toEqual([{run_id:run.id}]);
   expect(attempts(db,run.id)).toHaveLength(1);
  });
  expect(provider.requests).toBe(1);
 }finally{await host.close();provider.close();}
},120000);
