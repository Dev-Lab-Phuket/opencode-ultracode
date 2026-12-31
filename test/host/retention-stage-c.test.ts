import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {mkdir,realpath} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=<T>(v:unknown):T=>(v as {data?:T}).data??v as T;
test('one native host isolates compact authorization and a held workflow across canonical projects',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  const a=await realpath(host.directory);await mkdir(join(host.root,'other-project'));const b=await realpath(join(host.root,'other-project'));
  const request=async(directory:string,method:string,path:string,body?:unknown)=>{const response=await host!.response(method,path,body,directory);const text=await response.text();if(!response.ok)throw Error(method+' '+path+' in '+directory+' returned '+response.status+': '+text);return text?JSON.parse(text):undefined;};
  // Resolve directory-scoped fixture tools before creating sessions or invoking a workflow.
  for(const directory of [a,b]){const catalog=await request(directory,'POST','/api/rpc/ultracode.control.fixture/catalog',{input:{}}) as {output:{tools:string[]}};expect(catalog.output.tools).toContain('ultracode_run');}
  const lead=async(directory:string)=>unwrap<{id:string}>(await request(directory,'POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const originA=await lead(a),originB=await lead(b);
  const invoke=async(directory:string,origin:string,requestBody:unknown,tool='ultracode_control')=>(await request(directory,'POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,tool,request:requestBody}}) as {output:{text?:string;error?:string}}).output;
  provider.holdWhen(body=>JSON.stringify(body.messages).includes('retention-held-other-project'));
  const launched=await invoke(b,originB.id,{title:'Other project remains live',source:'return await agent("retention-held-other-project",{label:"held",agentType:"reader"});'},'ultracode_run');expect(launched.error).toBeUndefined();
  for(let i=0;i<300&&provider.requests===0;i++)await Bun.sleep(25);expect(provider.requests).toBe(1);
  type Snapshot={runs:{id:string;state:string;displayState:string;workspace:string;agents:{sessionID:string|null;state:string}[]}[]};
  const snapshot=async(directory=b,origin=originB.id)=>(await request(directory,'POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}}) as {output:Snapshot}).output;
  const held=await snapshot();expect(held.runs).toHaveLength(1);expect(held.runs[0]!.agents.length).toBeGreaterThan(0);expect(held.runs[0]!.workspace).toBe(b);expect(held.runs[0]!.displayState).toBe('running');expect((await snapshot(a,originA.id)).runs).toEqual([]);
  const busy=await invoke(b,originB.id,{action:'retention',input:{operation:'compact',confirm:true}});expect(busy.error).toContain('RETENTION_RUNTIME_BUSY');
  const foreign=await invoke(a,originB.id,{action:'retention',input:{operation:'compact',confirm:true}});expect(foreign.error).toContain('ACTION_PROJECT_DENIED');
  const compact=await invoke(a,originA.id,{action:'retention',input:{operation:'compact',confirm:true}});expect(compact.error).toBeUndefined();expect(JSON.parse(compact.text!).exitCode).toBe(0);
  expect(provider.requests).toBe(1);const unchanged=await snapshot();expect(unchanged.runs).toHaveLength(1);expect(unchanged.runs[0]!.id).toBe(held.runs[0]!.id);expect(unchanged.runs[0]!.state).toBe(held.runs[0]!.state);expect(unchanged.runs[0]!.displayState).toBe('running');expect(unchanged.runs[0]!.agents.map(agent=>agent.sessionID)).toEqual(held.runs[0]!.agents.map(agent=>agent.sessionID));provider.release();provider.finishHeld();
  let state='';for(let i=0;i<400;i++){state=(await snapshot()).runs[0]?.state??'';if(state==='succeeded')break;await Bun.sleep(25);}expect(state).toBe('succeeded');expect(provider.requests).toBe(1);
 }finally{provider.release();await host?.close();provider.close();}
},90000);
