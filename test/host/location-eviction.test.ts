import {expect,test} from 'bun:test';
import {resolve,join} from 'node:path';
import {Database} from 'bun:sqlite';
import {glob} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('location eviction migrates only bound runs and surviving checkout can launch',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  async function git(...args:string[]){const p=Bun.spawn(['git','-C',host.directory,...args],{stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);}
  await git('init');await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
  const other=join(host.directory,'other');await git('worktree','add','-b','other',other);
  const location=(directory:string)=>'?location[directory]='+encodeURIComponent(directory);
  const origin=async(directory:string)=>unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const main=await origin(host.directory); // First location creates the shared service.
  const survivor=await origin(other);
  const invoke=async(directory:string,id:string,request:any,tool='ultracode_run')=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke'+location(directory),{input:{origin:id,tool,request}}) as any).output;
  const source='return await agent("Return text",{label:"Read",agentType:"reader"});';
  provider.setMode('hold');
  expect((await invoke(host.directory,main.id,{source})).text).toContain('Started workflow');
  expect((await invoke(other,survivor.id,{source})).text).toContain('Started workflow');
  for(let i=0;i<600&&provider.requests<2;i++)await Bun.sleep(50);expect(provider.requests).toBe(2);
  await host.request('DELETE','/api/debug/location'+location(host.directory));
  provider.release();provider.finishHeld();
  const view=async()=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot'+location(other),{input:{scope:'all'}})) as any).output;
  let snapshot:any;
  for(let i=0;i<400;i++){snapshot=await view();if(snapshot.runs.length===2&&snapshot.runs.every((r:any)=>['succeeded','failed'].includes(r.state)))break;await Bun.sleep(50);}
  expect(snapshot.runs.map((r:any)=>r.state),JSON.stringify(snapshot)).toEqual(['succeeded','succeeded']);
  // Read only this disposable host's journal. The host defers disposing an evicted location while its sessions are busy, and a
  // workflow's run session stays busy until it reports, so the evicted run may finish in place; it migrates at most once.
  const journals:string[]=[];for await(const file of glob('**/*.sqlite',{cwd:host.root}))journals.push(join(host.root,file));
  let checked=false;
  for(const file of journals){const db=new Database(file,{readonly:true});try{if(!db.query("SELECT 1 FROM sqlite_master WHERE name='run_events'").get())continue;const rows=db.query('SELECT id,snapshot FROM runs').all() as {id:string;snapshot:string}[];if(rows.length!==2)continue;for(const row of rows){const run=JSON.parse(row.snapshot),events=db.query('SELECT type FROM run_events WHERE run_id=?').all(row.id) as {type:string}[];expect(run.policy.hostAgentNames).toContain("ultracode");const types=events.map(e=>e.type);expect(types.filter(t=>t==='HostMigrated').length).toBeLessThanOrEqual(run.origin===main.id?1:0);for(const type of ['AgentStalled','RestartContinuation','AutoResumed'])expect(types).not.toContain(type);expect(db.query('SELECT COUNT(*) AS n FROM attempts WHERE run_id=?').get(row.id)).toEqual({n:1});}checked=true;}finally{db.close();}}
  expect(checked).toBe(true);
  expect((await invoke(other,survivor.id,{source})).text).toContain('Started workflow');
  for(let i=0;i<400;i++){snapshot=await view();if(snapshot.runs.length===3&&snapshot.runs.every((r:any)=>r.state==='succeeded'))break;await Bun.sleep(50);}
  expect(snapshot.runs).toHaveLength(3);expect(snapshot.runs.every((r:any)=>r.state==='succeeded'),JSON.stringify(snapshot)).toBe(true);
  for(const file of journals){const db=new Database(file,{readonly:true});try{if(!db.query("SELECT 1 FROM sqlite_master WHERE name='runs'").get())continue;const rows=db.query("SELECT snapshot FROM runs").all() as {snapshot:string}[];expect(rows).toHaveLength(3);for(const row of rows)expect(JSON.parse(row.snapshot).policy.hostAgentNames).toContain("ultracode");}finally{db.close();}}
 }finally{await host.close();provider.close();}
},90000);
