import {expect,test} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=<T>(value:unknown):T=>(value as {data?:T}).data??value as T;
async function rpc<T>(host:PrivateHost,name:string,input:unknown):Promise<T>{const response=await host.response('POST','/api/rpc/'+name,{input});if(!response.ok)throw Error(name+': '+await response.text());return (await response.json() as {output:T}).output;}
test('installed fake-provider workflow stays healthy and roadmap reads survive inspection pressure',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin:resolve(import.meta.dir,'inspection-capacity/index.ts'),baseURL:provider.url});
  const origin=unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const plan=await rpc<{id:string}>(host,'ultracode.roadmap/request',{sessionId:origin.id,operation:'create',roadmapId:'inspection-pressure',title:'Inspection pressure',specRef:'specs/inspection.md',reason:'Verify reads survive optional presentation failure',milestones:[{id:'check',title:'Check',goal:'Return local evidence',acceptance:['Workflow remains healthy'],dependsOn:[]} ]});
  const launched=await rpc<{text?:string;error?:string}>(host,'ultracode.control.fixture/invoke',{origin:origin.id,tool:'ultracode_run',request:{title:'Inspection pressure fixture',source:'return await agent("Return local fixture evidence",{label:"Local evidence",agentType:"writer"});',roadmapId:plan.id,milestoneId:'check'}});
  expect(launched.error).toBeUndefined();let id='';
  for(let i=0;i<300;i++){const snapshot=await rpc<{runs:{id:string;state:string;displayState:string}[]}>(host,'ultracode.view.v1/snapshot',{sessionID:origin.id});const run=snapshot.runs[0];if(run?.state==='succeeded'){id=run.id;expect(run.displayState).toBe('done');break;}await Bun.sleep(30);}
  expect(id).not.toBe('');
  const probe=await rpc<{legacyCompatible:boolean;pointer:string;singleCopies:number;nested:boolean;warning:string;refreshWarning:string;retained:boolean;state:string;aggregateBytes:number;incomplete:boolean;newest:boolean;usage:unknown;capacity:number}>(host,'ultracode.inspection.fixture/probe',{id});
  if('error' in probe)throw Error(JSON.stringify(probe));
  expect(probe.legacyCompatible).toBe(true);expect(probe.pointer).toBe('{}');expect(probe.singleCopies).toBe(1);expect(probe.nested).toBe(true);expect(probe.warning).toContain('INSPECTION_CAPACITY');expect(probe.refreshWarning).toContain('INSPECTION_CAPACITY');expect(probe.retained).toBe(true);expect(probe.state).toBe('succeeded');expect(probe.aggregateBytes).toBeLessThan(768*1024);expect(probe.incomplete).toBe(true);expect(probe.newest).toBe(true);expect(probe.usage).toEqual({inputTokens:123,outputTokens:7,cost:0});expect(probe.capacity).toBe(4194304);
  const roadmaps=await rpc<{roadmaps:{id:string}[]}>(host,'ultracode.roadmaps/list',{sessionId:origin.id});expect(roadmaps.roadmaps.some(r=>r.id===plan.id)).toBe(true);
  const snapshot=await rpc<{runs:{id:string;state:string;displayState:string;inspectionWarning?:string}[]}>(host,'ultracode.view.v1/snapshot',{sessionID:origin.id});expect(snapshot.runs[0]?.state).toBe('succeeded');expect(snapshot.runs[0]?.displayState).toBe('done');expect(snapshot.runs[0]?.inspectionWarning).toContain('INSPECTION_CAPACITY');
  const sessions=unwrap<{id:string}[]>(await host.request('GET','/api/session'));for(const item of sessions)expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+item.id+'/permission'))).toEqual([]);expect(provider.requests).toBeGreaterThan(0);
 }finally{await host?.close();provider.close();}
},120000);
