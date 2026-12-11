import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('schema repair stays in one child and attempt, exhausts twice, and cancels during retry',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  async function invoke(request:any,tool='ultracode_run'){const r:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});expect(r.output.error,JSON.stringify(r)).toBeUndefined();return r.output.text;}
  async function snapshot(){const r:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});return r.output.runs[0];}
  async function done(){let r:any;for(let i=0;i<500;i++){r=await snapshot();if(['succeeded','failed','needs_attention'].includes(r?.state))break;await Bun.sleep(30);}expect(r?.state,JSON.stringify(r)).toBe('succeeded');return r;}
  const source='return await agent("Return ok",{agentType:"reader",schema:{type:"object",required:["ok"],properties:{ok:{type:"boolean"}}}});';
  provider.setResponses(['{"ok":"wrong"}','{"ok":true}']);await invoke({source});const repaired=await done();expect(repaired.result).toEqual({ok:true});expect(repaired.agents).toHaveLength(1);
  const child=unwrap(await host.request('GET','/api/session/'+repaired.agents[0].sessionID));expect(child.agent).toBe('ultracode');
  const transcript:any=unwrap(await host.request('GET','/api/session/'+repaired.agents[0].sessionID+'/context'));const users=transcript.filter((m:any)=>m.type==='user');expect(users).toHaveLength(2);expect(users[1].text).toContain('Validation error:');expect(users[1].text).toContain('Requested JSON Schema:');
  provider.setResponses(['not JSON']);await invoke({source});const exhausted=await done();expect(exhausted.result).toBeNull();const exhaustedContext:any=unwrap(await host.request('GET','/api/session/'+exhausted.agents[0].sessionID+'/context'));expect(exhaustedContext.filter((m:any)=>m.type==='user')).toHaveLength(3);
  provider.setResponses(['not JSON'],true);const start=provider.requests;await invoke({source});for(let i=0;i<500&&provider.requests<start+2;i++)await Bun.sleep(20);expect(provider.requests).toBe(start+2);const active=await snapshot();await host.request('POST','/api/session/'+active.agents[0].sessionID+'/interrupt',{});expect((await done()).result).toBeNull();
 }finally{await host.close();provider.close();}
},60000);
