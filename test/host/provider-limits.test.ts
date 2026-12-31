import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v,plugin=resolve(import.meta.dir,'control/index.ts');
async function until<T>(read:()=>Promise<T>,done:(v:T)=>boolean,ms=20000):Promise<T>{const end=Date.now()+ms;let value:T;do{value=await read();if(done(value))return value;await Bun.sleep(50);}while(Date.now()<end);throw Error('Condition timed out: '+JSON.stringify(value!));}
async function setup(host:PrivateHost,source='return await agent("fixture",{stallMs:500});'){
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
 const invoke=async(request:any,tool='ultracode_control')=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as any).output;
 expect((await invoke({source},'ultracode_run')).error).toBeUndefined();
 const view=()=>host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}).then((r:any)=>r.output.runs[0]);
 const run:any=await until(view,r=>!!r);return {origin:origin.id,id:run.id,view,invoke,inspect:async()=>JSON.parse((await invoke({action:'inspect',id:run.id})).text)};
}
const quota=(at:number)=>({error:{type:'usage_limit_reached',message:'You have reached your usage limit',resets_at:at}}),quotaIn=(ms:number)=>()=>quota(Date.now()+ms);
test('quota wait journals visibility and same-session continuation without stall restart',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(1,429,quotaIn(3000));const run=await setup(host);
 const waiting:any=await until(run.inspect,r=>!!r.agents[0]?.limitWait);expect(waiting.limitWaitCount).toBe(1);expect(waiting.agents[0].limitWait.waitNumber).toBe(1);
 const child=(await run.view()).agents[0].sessionID;await until(run.view,r=>r.state==='succeeded');const inspected=await run.inspect();
 expect(inspected.events.filter((e:any)=>e.type==='LimitWait')).toHaveLength(1);expect(inspected.events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(0);expect(inspected.attempts).toHaveLength(1);
 expect((await run.view()).agents[0].sessionID).toBe(child);expect(unwrap(await host.request('GET','/api/session')).filter(isUnit)).toHaveLength(1);
 expect(JSON.stringify(unwrap(await host.request('GET','/api/session/'+child+'/context')))).toContain('The limit has reset');
 }finally{await host.close();provider.close();}
},45000);
for(const parallel of [false,true])test('third quota hit exhausts run-wide waits '+parallel,async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(3,429,quota(Date.now()));const run=await setup(host,parallel?'return await parallel([()=>agent("fixture")]);':'return await agent("fixture");');
 const result:any=await until(run.view,r=>['succeeded','failed'].includes(r.state));const inspected=await run.inspect();expect(result.state).toBe(parallel?'succeeded':'failed');expect(inspected.events.filter((e:any)=>e.type==='LimitWait')).toHaveLength(2);expect(JSON.stringify(inspected)).toContain('usage limit: control-fixture/fixture');
 }finally{await host.close();provider.close();}
},45000);
test('distant reset fails immediately',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(1,429,quota(Date.now()+172800000));const run=await setup(host,'return await agent("fixture");');await until(run.view,r=>r.state==='failed');const inspected=await run.inspect();
 expect(inspected.limitWaitCount).toBe(0);expect(inspected.events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(0);expect(inspected.attempts).toHaveLength(1);expect(JSON.stringify(inspected)).toContain('usage limit:');
 }finally{await host.close();provider.close();}
},30000);
for(const action of ['stop','pause'])test(action+' interrupts provider wait promptly',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{provider.setLimit(1,429,quotaIn(3000));const run=await setup(host);await until(run.inspect,r=>!!r.agents[0]?.limitWait);expect((await run.invoke({action,id:run.id})).error).toBeUndefined();await until(run.view,r=>r.state===(action==='pause'?'paused':'stopped'),5000);if(action==='pause'){await Bun.sleep(6000);expect((await run.invoke({action:'resume',id:run.id})).error).toBeUndefined();await until(run.view,r=>r.state==='succeeded');expect((await run.inspect()).limitWaitCount).toBe(1);}}finally{await host.close();provider.close();}
},45000);
for(const crash of [false,true])test('provider wait survives '+(crash?'crash':'shutdown'),async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(1,429,quotaIn(5000));const run=await setup(host);await until(run.inspect,r=>!!r.agents[0]?.limitWait);const child=(await run.view()).agents[0].sessionID,root=host.root,origin=run.origin;
 if(crash)await host.crash();else await host.shutdown();host=await PrivateHost.start({plugin,baseURL:provider.url,root});
 const view=()=>host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}}).then((r:any)=>r.output.runs[0]);await until(view,r=>r?.state==='succeeded');const current:any=await view();expect(current.agents[0].sessionID).toBe(child);expect(current.limitWaitCount).toBe(1);expect(current.agents[0].attempts).toHaveLength(1);
 }finally{await host.close();provider.close();}
},45000);
// OpenCode 2.1.4 retries rate limits itself on a fixed backoff (about ten tries over 90-100 s, measured) before the
// turn settles; the plugin wait can only start after that, so this test's deadline covers the host's own schedule.
test('rate-limit settlement after native retries waits and continues',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(12,429,{error:{type:'rate_limit_error',message:'Rate limit reached for requests'}},{'retry-after-ms':'10'});const run=await setup(host,'return await agent("fixture");');await until(run.inspect,r=>!!r.agents[0]?.limitWait,150000);provider.setLimit(0,429,{});await until(run.view,r=>r.state==='succeeded');expect((await run.inspect()).limitWaitCount).toBe(1);
 }finally{await host.close();provider.close();}
},180000);
// A long provider retry-after keeps the host's own retry pending for that long; it is waiting, never a stall.
test('a pending native provider retry is not a stall and is visible',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 provider.setLimit(5,429,{error:{type:'rate_limit_error',message:'Rate limit reached for requests'}},{'retry-after':'3600'});const run=await setup(host,'return await agent("fixture",{stallMs:1000});');
 // The host retries once immediately, then waits out retry-after (capped by OpenCode 2.1.4 at 15 minutes).
 const waiting:any=await until(run.view,r=>!!r.providerRetry&&r.providerRetry.at>Date.now()+600000,20000);expect(waiting.agents[0].providerRetry.reason).toContain('Rate limit');
 await Bun.sleep(5000);const inspected=await run.inspect();expect(inspected.events.filter((e:any)=>e.type==='AgentStalled')).toHaveLength(0);expect(inspected.attempts).toHaveLength(1);expect(inspected.limitWaitCount).toBe(0);
 expect((await run.invoke({action:'stop',id:run.id})).error).toBeUndefined();await until(run.view,r=>r.state==='stopped',10000);
 }finally{await host.close();provider.close();}
},45000);
test('wait holds new same-run calls but not running calls or another run',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin,baseURL:provider.url});try{
 // Aim the limit at the 'limited' agent: parallel agents reach the provider in nondeterministic order.
 provider.setLimit(1,429,quotaIn(12000),{},body=>JSON.stringify(body.messages).includes('limited'));provider.setResponder(body=>({tool:{name:'shell',input:{command:'sleep 0.5',description:'running agent continues'}}}));
 const first=await setup(host,'return await parallel([()=>agent("limited"),async()=>{await agent("already running");return await agent("not started yet");}]);');
 await until(first.inspect,r=>!!r.agents[0]?.limitWait);await until(first.inspect,r=>r.agents.length===3);const pending=await first.inspect();expect(pending.agents[1].state).toBe('settled');expect(pending.agents[2].state).toBe('prepared');
 const other=await setup(host,'return await agent("other run");');await until(other.view,r=>r.state==='succeeded');expect((await first.inspect()).agents[2].state).toBe('prepared');await until(first.view,r=>r.state==='succeeded');
 }finally{await host.close();provider.close();}
},45000);
