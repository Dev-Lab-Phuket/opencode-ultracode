import {expect,test} from 'bun:test';import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(value:any)=>value?.data??value;
test('installed host leaves incomplete launch unauthorized across reconnect and permits only safe stop then dismissal',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'incomplete-launch-fixture/index.ts');const host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const session=async(parentID?:string)=>unwrap(await host.request('POST','/api/session',{...(parentID?{parentID}:{}),agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const origin=await session(),desc=await session(origin.id),other=await session();
  const rpc=async(id:string,method:string,input:any)=>(await host.request('POST','/api/rpc/'+id+'/'+method,{input}) as any).output;
  const invoke=async(request:any,caller=origin.id)=>rpc('ultracode.control.fixture','invoke',{origin:caller,request});
  const snapshot=async()=>rpc('ultracode.view.v1','snapshot',{sessionID:origin.id});
  const {id}=await rpc('ultracode.launch.fixture','partial',{origin:origin.id});
  const before=await invoke({action:'inspect',id});expect(before.error).toBeUndefined();const inspected=JSON.parse(before.text);expect(inspected.events.map((e:any)=>e.type)).toEqual(['RunCreated']);expect(inspected.run).toMatchObject({displayState:'incomplete',state:'awaiting_approval',active:false,callsCount:0});
  await rpc('ultracode.launch.fixture','reconnect',{});expect(await invoke({action:'inspect',id})).toEqual(before);
  expect((await snapshot()).runs[0]).toMatchObject({id,displayState:'incomplete',title:'Workflow',displayReason:'Launch was not authorized; no workflow execution started.'});expect((await invoke({action:'status',id})).text).toContain('State: Launch incomplete; Launch was not authorized; no workflow execution started.');
  expect((await invoke({action:'stop',id},other.id)).error).toContain('ORIGIN_CONTROL_DENIED');expect((await invoke({action:'inspect',id:'missing'},other.id)).error).toContain('ORIGIN_CONTROL_DENIED');
  const premature=await host.response('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID:origin.id,action:'dismiss',id}});expect(premature.ok).toBe(false);expect(await premature.text()).toContain('DISMISS_REQUIRES_TERMINAL');
  expect(await rpc('ultracode.actions.v1','request',{sessionID:desc.id,action:'stop',id})).toEqual({text:'stop requested.'});
  const stopped=await invoke({action:'inspect',id});const terminal=JSON.parse(stopped.text);expect(terminal.run).toMatchObject({state:'stopped',active:false,callsCount:0});expect(terminal.events.slice(0,1)).toEqual(inspected.events);expect(terminal.events.at(-1)).toMatchObject({type:'ControlSettled'});expect(JSON.parse(terminal.events.at(-1).payload).proof).toBe('no-dispatch-intents');
  await rpc('ultracode.actions.v1','request',{sessionID:origin.id,action:'dismiss',id});expect((await snapshot()).runs).toEqual([]);expect(await invoke({action:'inspect',id})).toEqual(stopped);
  await rpc('ultracode.launch.fixture','reconnect',{});expect((await snapshot()).runs).toEqual([]);expect(await invoke({action:'inspect',id})).toEqual(stopped);
  expect(provider.requests).toBe(0);for(const caller of [origin,desc,other])expect(unwrap(await host.request('GET','/api/session/'+caller.id+'/permission'))).toEqual([]);
 }finally{await host.close();provider.close();}
},60000);
