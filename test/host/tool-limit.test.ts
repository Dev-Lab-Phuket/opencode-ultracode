import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
async function until<T>(read:()=>Promise<T>,done:(v:T)=>boolean,ms=30000):Promise<T>{const end=Date.now()+ms;let value:T;do{value=await read();if(done(value))return value;await Bun.sleep(50);}while(Date.now()<end);throw Error('Condition timed out: '+JSON.stringify(value!));}
// A running tool suspends the stall window; an agent that never stops calling tools must still end.
test('an agent looping on tool calls is interrupted at maxToolCalls and the workflow continues',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'tool-limit/index.ts'),baseURL:provider.url});
 try{
  provider.setResponder(()=>{provider.retryTool('read',{path:'opencode.json'});return {tool:{name:'read',input:{path:'opencode.json'}}};});
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:any,tool='ultracode_control')=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as any).output;
  const launch=await invoke({source:'const r=await agent("loop on tools");return {r};'},'ultracode_run');expect(launch.error).toBeUndefined();
  const view=()=>host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}).then((r:any)=>r.output.runs[0]);
  const run:any=await until(view,r=>!!r&&['succeeded','failed'].includes(r.state));
  const inspected=(await invoke({action:'inspect',id:run.id})).text;
  expect(inspected).toContain('TOOL_CALL_LIMIT');
  // Three permitted calls, one refused call, then the interrupted turn; never an unbounded loop.
  const settled=provider.requests;expect(settled).toBeLessThanOrEqual(8);
  await Bun.sleep(1500);expect(provider.requests).toBe(settled);
  const transcript:any[]=unwrap(await host.request('GET','/api/session/'+run.agents[0].sessionID+'/context'));expect(transcript.at(-1).type).toBe('idle');
 }finally{await host.close();provider.close();}
},60000);
