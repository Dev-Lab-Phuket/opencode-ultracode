import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {glob} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {waitFor} from '../../scripts/test-wait';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';

test('a failed successor initialization releases ownership and the same location can retry',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'handover-setup-failure-fixture/index.ts'),baseURL:provider.url});
 try{
  const {directory}=host,other=join(directory,'other');
  async function git(...args:string[]){const p=Bun.spawn(['git','-C',directory,...args],{stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);}
  await git('init');await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
  await git('worktree','add','-b','other',other);
  const rpc=async<T>(dir:string,method:string,input:unknown)=>(await host.request('POST','/api/rpc/'+method+'?location[directory]='+encodeURIComponent(dir),{input}) as {output:T}).output;
  const fixture=(dir:string,method:string,input:unknown={})=>rpc<{opened?:boolean;aged?:number;text?:string;error?:string}>(dir,'ultracode.setup-failure.fixture/'+method,input);
  const origin=await host.request('POST','/api/session',{agent:'build',model:{providerID:'setup-failure-fixture',id:'fixture'},location:{directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}) as {id:string;data?:{id:string}};
  const originID=(origin.data??origin).id;
  expect(await fixture(directory,'open')).toEqual({opened:true});
  const paths:string[]=[];for await(const path of glob('**/journal.sqlite',{cwd:host.root}))paths.push(join(host.root,path));
  expect(paths).toHaveLength(1);
  const journal=<T>(read:(db:Database)=>T)=>{const db=new Database(paths[0]!,{readonly:true});try{return read(db);}finally{db.close();}};
  const owners=()=>journal(db=>db.query('SELECT epoch,pid FROM owners').all() as {epoch:number;pid:number}[]);
  const initial=owners();expect(initial).toEqual([{epoch:1,pid:expect.any(Number)}]);
  const pid=initial[0]!.pid;expect(pid).toBeGreaterThan(0);
  // The same module acts as the successor when the fixture ages the original version stamp.
  expect(await fixture(directory,'age')).toEqual({aged:1});
  const failed=await fixture(other,'open',{fail:true});
  expect(failed.error).toContain('FIXTURE_OWNERSHIP_BOUNDARY_INSTALL');
  expect(owners()).toEqual([{epoch:2,pid:0}]);
  expect(journal(db=>db.query('SELECT id FROM runs').all())).toEqual([]);
  expect(provider.requests).toBe(0);

  // Retirement cleared the route and the successor failed. The already-registered location recovers a service on
  // its next request, without opening another location or reloading.
  const launched=await fixture(directory,'launch',{origin:originID});
  expect(owners()).toEqual([{epoch:3,pid}]);
  expect(launched.text).toContain('Started workflow');
  type Run={id:string;state:string;originSessionID:string;progress:{agentsTotal:number;agentsDone:number;agentsFailed:number}};
  const snapshot=await waitFor(()=>rpc<{runs:Run[]}>(directory,'ultracode.view.v1/snapshot',{scope:'all'}),value=>value.runs.some(run=>['succeeded','failed','blocked','stopped'].includes(run.state)),{timeoutMs:20000,intervalMs:50,label:'workflow after failed successor initialization'});
  expect(snapshot.runs).toHaveLength(1);
  const run=snapshot.runs[0]!;
  expect(run).toMatchObject({originSessionID:originID,state:'succeeded',progress:{agentsTotal:1,agentsDone:1,agentsFailed:0}});
  journal(db=>{
   expect(db.query('SELECT id,state FROM runs').all()).toEqual([{id:run.id,state:'succeeded'}]);
   expect(db.query('SELECT run_id,owner_epoch FROM attempts').all()).toEqual([{run_id:run.id,owner_epoch:3}]);
  });
  expect(provider.requests).toBe(1);
  // The location that failed can still open later and joins the recovered service.
  expect(await fixture(other,'open')).toEqual({opened:true});
  expect(owners()).toEqual([{epoch:3,pid}]);
 }finally{await host.close();provider.close();}
},90000);
