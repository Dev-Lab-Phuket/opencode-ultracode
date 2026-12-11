import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v;
const plugin=resolve(import.meta.dir,'control/index.ts');
async function until<T>(read:()=>Promise<T>,done:(v:T)=>boolean,ms=20000):Promise<T>{const end=Date.now()+ms;let value:T;do{value=await read();if(done(value))return value;await Bun.sleep(50);}while(Date.now()<end);throw Error('Condition timed out: '+JSON.stringify(value!));}
async function setup(host:PrivateHost,source:string){
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
 const invoke=async(request:any,tool='ultracode_control')=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as any).output;
 const launch=await invoke({source},'ultracode_run');expect(launch.error).toBeUndefined();
 const view=()=>host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}).then((r:any)=>r.output.runs[0]);
 const run:any=await until(view,r=>!!r);
 return {origin:origin.id,id:run.id,view,inspect:async()=>JSON.parse((await invoke({action:'inspect',id:run.id})).text),invoke};
}
test('silent native output restarts in a fresh session and succeeds',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  provider.holdWhen(()=>provider.requests===1);
  const run=await setup(host,'return await agent("fixture",{stallMs:1500});');
  await until(run.view,r=>r.state==='succeeded');
  const inspected=await run.inspect();expect(inspected.events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(1);
  expect(inspected.agents[0].attempt).toBe(2);
  expect(unwrap(await host.request('GET','/api/session')).filter(isUnit)).toHaveLength(2);
 }finally{await host.close();provider.close();}
},45000);
for(const parallel of [false,true])test('six stalls exhaust '+(parallel?'parallel':'direct')+' agent',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  provider.setMode('hold');const call='agent("fixture",{stallMs:500})';
  const run=await setup(host,parallel?'return await parallel([()=>'+call+']);':'return await '+call+';');
  const view=await until(run.view,r=>['succeeded','failed'].includes(r.state),30000);
  const inspected=await run.inspect();expect(inspected.events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(6);
  expect(JSON.stringify(inspected)).toContain('agent stalled on all 6 attempts');
  expect(view.state).toBe(parallel?'succeeded':'failed');
 }finally{await host.close();provider.close();}
},45000);
test('running native shell is excluded from the stall window',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  provider.setTool('shell',{command:'sleep 3',description:'stall exclusion'});
  const run=await setup(host,'return await agent("fixture",{stallMs:1000});');
  await until(run.view,r=>r.state==='succeeded');
  expect((await run.inspect()).events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(0);
 }finally{await host.close();provider.close();}
},45000);
for(const action of ['stop','pause'])test(action+' prevents stall restarts',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  provider.setMode('hold');const run=await setup(host,'return await agent("fixture",{stallMs:1500});');
  await until(async()=>provider.requests,n=>n===1);
  expect((await run.invoke({action,id:run.id})).error).toBeUndefined();
  await Bun.sleep(2200);
  expect((await run.inspect()).events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(0);
  expect(provider.requests).toBe(1);
 }finally{await host.close();provider.close();}
},45000);
test('stall replacement survives service restart with the same attempt count',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  provider.setMode('hold');const run=await setup(host,'return await agent("fixture",{stallMs:1500});');
  await until(async()=>provider.requests,n=>n===2);
  const before=await run.inspect();expect(before.agents[0].attempt).toBe(2);
  const root=host.root;await host.crash();provider.release();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  const view=()=>host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:run.origin}}).then((r:any)=>r.output.runs[0]);
  await until(view,r=>r.state==='succeeded');
  const reply:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:run.origin,request:{action:'inspect',id:run.id}}});
  const after=JSON.parse(reply.output.text);expect(after.agents[0].attempt).toBe(2);expect(after.agents[0].stallRestarts).toHaveLength(1);
  expect(provider.requests).toBe(3);
 }finally{await host.close();provider.close();}
},45000);
