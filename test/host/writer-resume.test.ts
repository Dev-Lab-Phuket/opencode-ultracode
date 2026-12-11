import {expect,test} from 'bun:test';
import {resolve,join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit,isDelivery} from './sessions';
const unwrap=(v:any)=>v?.data??v;
for(const shutdown of ['crash','shutdown'] as const)test('partially applied writer continues existing session after '+shutdown,async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setTool('shell',{command:'printf first >> fixture.txt',description:'Apply first part once'});provider.holdAfterNextRequest();
  await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Writer restart',source:'return await agent("Apply first then second exactly once; inspect files before continuing and return JSON",{label:"Write fixture",agentType:"writer"});'}}});
  for(let i=0;i<150&&provider.requests<2;i++)await Bun.sleep(50);expect(provider.requests).toBe(2);expect(await readFile(join(host.directory,'fixture.txt'),'utf8')).toBe('first');
  const child=unwrap(await host.request('GET','/api/session')).find(isUnit);
  const root=host.root;await host[shutdown]();provider.release();
  // Continue by inspecting the file, then finish the edit; the prior append must not run again.
  provider.retryTool('shell',{command:'test "$(< fixture.txt)" = first && printf second >> fixture.txt',description:'Inspect and finish without repeating the first edit'});
  host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  let view:any;for(let i=0;i<250;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','needs_attention','failed'].includes(view.runs[0]?.state))break;await Bun.sleep(50);}expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');
  expect(await readFile(join(host.directory,'fixture.txt'),'utf8')).toBe('firstsecond');
  const sessions=unwrap(await host.request('GET','/api/session'));expect(sessions.filter(isUnit)).toHaveLength(1);expect(sessions.some((s:any)=>s.id===child.id)).toBe(true);
  const history=unwrap(await host.request('GET','/api/session/'+child.id+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(2);
  let lead:any[]=[];for(let i=0;i<500;i++){lead=unwrap(await host.request('GET','/api/session/'+origin.id+'/context'));if(lead.some(isDelivery))break;await Bun.sleep(20);}expect(lead.filter(isDelivery)).toHaveLength(1);
 }finally{await host.close();provider.close();}
},60000);
