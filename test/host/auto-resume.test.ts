import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit,isDelivery} from './sessions';
const unwrap=(v:any)=>v?.data??v;
for(const shutdown of ['crash','shutdown'] as const)test('workflow automatically continues its native child after '+shutdown,async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setMode('hold');const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Restart probe',source:'return await agent("Read fixture and return JSON",{label:"Read fixture",agentType:"reader"});'}}});expect(response.output.text).toContain('Started workflow');
  for(let i=0;i<150&&provider.requests===0;i++)await Bun.sleep(50);expect(provider.requests).toBeGreaterThan(0);
  const sessions=unwrap(await host.request('GET','/api/session'));const child=sessions.find(isUnit);expect(child).toBeDefined();
  const root=host.root;await host[shutdown]();provider.setMode('success');host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  let view:any;for(let i=0;i<250;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','needs_attention','failed'].includes(view.runs[0]?.state))break;await Bun.sleep(50);}expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');
  expect(view.runs[0].restartCount).toBe(1);const inspected:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,request:{action:'inspect',id:view.runs[0].id}}});expect(JSON.stringify(inspected)).toContain('Restart recovery requested');expect(JSON.stringify(inspected)).not.toContain('Resumed after restart');
  const history=unwrap(await host.request('GET','/api/session/'+child.id+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(2);const finalSessions=unwrap(await host.request('GET','/api/session'));expect(finalSessions.filter((s:any)=>s.metadata?.ultracode?.ordinal===1).length).toBeGreaterThanOrEqual(1);
  let deliveries:any[]=[];for(let i=0;i<250;i++){const lead=unwrap(await host.request("GET","/api/session/"+origin.id+"/context"));deliveries=lead.filter(isDelivery);if(deliveries.length)break;await Bun.sleep(50);}expect(deliveries).toHaveLength(1);
 }finally{await host.close();provider.close();}
},60000);
