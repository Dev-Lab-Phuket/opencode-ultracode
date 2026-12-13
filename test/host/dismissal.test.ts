import {expect,test} from 'bun:test';import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
import {waitFor} from '../../scripts/test-wait';
const unwrap=(v:any)=>v?.data??v;

test('installed action RPC durably dismisses terminal runs without deleting inspection or hiding retries',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'control/index.ts');let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const session=async()=>unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const origin=await session(),other=await session();
  const invoke=async(request:any,tool='ultracode_control',caller=origin.id)=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:caller,tool,request}}) as any).output;
  const snapshot=async()=>(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output.runs;
  const action=async(action:string,id:string,sessionID=origin.id)=>(await host.request('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID,action,id}}) as any).output;
  const rejected=async(action:string,id:string,sessionID:string,code:string)=>{const response=await host.response('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID,action,id}});expect(response.ok).toBe(false);expect(await response.text()).toContain(code);};
  const settle=async(wanted:string)=>{let runs:any[]=[];for(let i=0;i<250;i++){runs=await snapshot();if(runs[0]?.state===wanted)return runs[0];await Bun.sleep(30);}throw Error('not settled: '+JSON.stringify(runs));};
  expect((await invoke({title:'Dismiss me',source:'throw Error("fixture failure");'},'ultracode_run')).error).toBeUndefined();const run=await settle('failed'),id=run.id;
  // Terminal state is visible before completion delivery and task cleanup finish.
  const before=await waitFor(()=>invoke({action:'inspect',id}),value=>{const inspected=JSON.parse(value.text);return inspected.run.state==='failed'&&inspected.run.active===false&&inspected.events.some((event:any)=>event.type==='NotificationAccepted');},{timeoutMs:7500,label:'failed run delivery and task cleanup'});expect(before.error).toBeUndefined();
  await rejected('dismiss',id,other.id,'ACTION_SESSION_FAMILY_DENIED');expect(await snapshot()).toHaveLength(1);
  expect(await action('dismiss',id)).toEqual({text:'dismiss requested.'});expect(await action('dismiss',id)).toEqual({text:'dismiss requested.'});expect(await snapshot()).toEqual([]);
  expect(await invoke({action:'inspect',id})).toEqual(before);expect((await invoke({action:'status',id})).text).toContain('State: failed');
  const root=host.root;await host.shutdown();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  expect(await snapshot()).toEqual([]);expect(await invoke({action:'inspect',id})).toEqual(before);
  await rejected('undismiss',id,other.id,'ACTION_SESSION_FAMILY_DENIED');expect(await snapshot()).toEqual([]);
  // The registered agent tool can restore a hidden run by ID.
  expect((await invoke({action:'undismiss',id})).error).toBeUndefined();expect(await snapshot()).toHaveLength(1);
  expect(await action('undismiss',id)).toEqual({text:'undismiss requested.'});expect((await invoke({action:'dismiss',id})).error).toBeUndefined();expect(await snapshot()).toEqual([]);
  provider.setMode('hold');expect((await invoke({resumeFromRunId:id,source:'return await agent("hold",{label:"Work",agentType:"reader"});'},'ultracode_run')).error).toBeUndefined();
  const active=(await snapshot())[0];expect(active.id).toBe(id);expect(['awaiting_approval','running','recovering']).toContain(active.state);await rejected('dismiss',id,origin.id,'DISMISS_REQUIRES_TERMINAL');
  let child:string|undefined;for(let i=0;i<200&&!child;i++){child=(await snapshot())[0]?.agents[0]?.sessionID;if(!child)await Bun.sleep(30);}expect(child).toBeDefined();
  for(let i=0;i<200&&!provider.requests;i++)await Bun.sleep(30);expect(provider.requests).toBeGreaterThan(0);
  await rejected('dismiss',id,child!,'ACTION_OWNED_CHILD_DENIED');
  const roadmaps=await host.response('POST','/api/rpc/ultracode.roadmaps/list',{input:{sessionId:child}});
  expect(roadmaps.ok).toBe(false);expect(await roadmaps.json()).toMatchObject({type:'action.rejected',data:{code:'ACTION_OWNED_CHILD_DENIED'}});
  // Controls add no permission prompts under an ordinary native allow-all session.
  expect(unwrap(await host.request('GET','/api/session/'+origin.id+'/permission'))).toEqual([]);expect(unwrap(await host.request('GET','/api/session/'+child+'/permission'))).toEqual([]);
  await action('stop',id);await settle('stopped');expect((await snapshot())[0].id).toBe(id);expect((await snapshot())[0].retryCount).toBe(1);
 }finally{await host.close();provider.close();}
},60000);
