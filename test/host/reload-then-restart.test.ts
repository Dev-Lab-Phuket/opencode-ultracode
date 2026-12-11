import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v;
// Production: an interruption queued a restart continuation and a second interruption killed the agent loop that had
// admitted it. Reconciliation must schedule the admitted continuation again (not wait for a stall restart) and finish.
for(const [first,second] of [['crash','crash'],['shutdown','crash'],['reload','crash']] as const)test('agent interrupted again while running its restart continuation resumes and completes ('+first+' then '+second+')',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'control/index.ts');let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setMode('hold');
  const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Twice',source:'const value=await agent("fixture",{label:"busy",agentType:"writer"});return {handled:true,value};'}}});expect(response.output.error).toBeUndefined();
  for(let i=0;i<400&&provider.requests===0;i++)await Bun.sleep(25);expect(provider.requests).toBe(1);
  const child=unwrap(await host.request('GET','/api/session')).find(isUnit);expect(child).toBeDefined();
  // Poll through the plugin like a connected client; an untouched private host may evict idle location services.
  const events=async()=>{const snapshot:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});const id=snapshot.output.runs[0]?.id;if(!id)return [];const inspect:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,request:{action:'inspect',id}}});return (JSON.parse(inspect.output.text??'{}').events??[]).map((e:any)=>e.type);};
  const continued=async()=>{for(let i=0;i<600;i++){if((await events()).includes('RestartContinuation'))return true;await Bun.sleep(25);}return false;};
  if(first==='reload'){const reloaded:any=await host.request('POST','/api/rpc/ultracode.lifecycle.fixture/reload',{input:{}});expect(reloaded.output.loaded).toBe(true);}
  else{const root=host.root;await host[first]();host=await PrivateHost.start({root,plugin,baseURL:provider.url});}
  const ran=await continued();const snapshot:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});const details:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,request:{action:'inspect',id:snapshot.output.runs[0].id}}});const native=unwrap(await host.request('GET','/api/session/'+child.id+'/context'));expect(ran,JSON.stringify({details:details.output,native})).toBe(true);
  const root=host.root;await host[second]();provider.setMode('success');host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  let view:any;for(let i=0;i<800;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','failed','needs_attention'].includes(view.runs[0]?.state))break;await Bun.sleep(25);}
  expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');
  const inspect:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,request:{action:'inspect',id:view.runs[0].id}}});const final=JSON.parse(inspect.output.text);
  expect(final.events.filter((e:any)=>e.type==='AgentStalled')).toEqual([]);expect(final.agents[0].attempt).toBe(1);
 }finally{await host.close();provider.close();}
},90000);
