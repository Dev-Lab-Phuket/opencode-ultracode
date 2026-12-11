import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(value:any)=>value?.data??value;
// Missing read-profile children have no workspace effects to reconcile.
test('missing native child after crash fails closed with a concrete reason',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setMode('hold');const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Missing child',source:'return await agent("Original missing child task",{label:"Read fixture",agentType:"reader"});'}}});expect(response.output.text).toContain('Started workflow');
  for(let i=0;i<150&&provider.requests===0;i++)await Bun.sleep(50);expect(provider.requests).toBeGreaterThan(0);
  const child=unwrap(await host.request('GET','/api/session')).find(isUnit);expect(child).toBeDefined();
  const root=host.root;await host.crash();
  // Remove through the public API before production control recovery starts.
  host=await PrivateHost.start({root});await host.request('DELETE','/api/session/'+child.id);await host.crash();
  provider.setMode('success');host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  let view:any;for(let i=0;i<250;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','needs_attention','failed'].includes(view.runs[0]?.state))break;await Bun.sleep(50);}
  expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');const sessions=unwrap(await host.request('GET','/api/session'));expect(sessions.filter(isUnit)).toHaveLength(0);
 }finally{await host.close();provider.close();}
},60000);