import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=<T>(v:unknown):T=>(v as {data?:T}).data??v as T;
test('installed host performs actual archive, reloads safely, then completes healthy fixture workflow without prompts',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  const origin=unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:unknown,tool='ultracode_control')=>{const r=await host!.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as {output:{text:string;error?:string}};expect(r.output.error).toBeUndefined();return r.output.text;};
  const child=unwrap<{id:string}>(await host.request('POST','/api/session',{parentID:origin.id,agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  await host.request('POST','/api/rpc/ultracode.retention.fixture/seed',{input:{archive:true,origin:origin.id,child:child.id}});
  const applied=JSON.parse(await invoke({action:'retention',input:{operation:'apply',confirm:true,familyIds:['archive-host']}}));expect(applied.familiesArchived).toBe(1);expect(applied.archiveLogicalBytesFreed).toBeGreaterThan(90000);
   const compacted=JSON.parse(await invoke({action:'retention',input:{operation:'compact',confirm:true}}));expect(compacted.exitCode).toBe(0);expect(compacted.integrity).toBe('ok');expect(compacted.historyCountsPreserved).toBe(true);
  await host.request('POST','/api/rpc/ultracode.lifecycle.fixture/reload',{input:{}});
  const denied=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:child.id,request:{action:'retention',input:{operation:'report'}}}}) as {output:{error?:string}};expect(denied.output.error).toContain('OWNED_CHILD');
  const persistedRoot=host.root;await host.crash();host=await PrivateHost.start({root:persistedRoot,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  const restartDenied=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:child.id,request:{action:'retention',input:{operation:'report'}}}}) as {output:{error?:string}};expect(restartDenied.output.error).toContain('OWNED_CHILD');
  const archived=await invoke({action:'inspect',id:'archive-host'});expect(archived).toContain('HISTORY_EXPIRED');
  await invoke({title:'Healthy after archive',source:'return await agent("healthy after archive",{label:"healthy",agentType:"writer"});'},'ultracode_run');
  let view:{runs:{title:string;state:string;replayAvailable?:boolean}[]}={runs:[]};for(let i=0;i<400;i++){const response=await host.response('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});const body=await response.text();expect(response.ok,body).toBe(true);view=(JSON.parse(body) as {output:typeof view}).output;if(view.runs.find(r=>r.title==='Healthy after archive')?.state==='succeeded')break;await Bun.sleep(25);}
  expect(view.runs.find(r=>r.title==='Healthy after archive')?.state).toBe('succeeded');expect(view.runs.find(r=>r.title==='Workflow')?.replayAvailable).toBe(false);expect(provider.requests,JSON.stringify(view)).toBeGreaterThan(0);
  const sessions=unwrap<{id:string}[]>(await host.request('GET','/api/session'));for(const s of sessions)expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+s.id+'/permission'))).toEqual([]);
 }finally{await host?.close();provider.close();}
},90000);
