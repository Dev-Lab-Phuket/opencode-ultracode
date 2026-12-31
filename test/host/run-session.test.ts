import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit,isRunSession,isDelivery} from './sessions';
const unwrap=(v:any)=>v?.data??v;
const plugin=resolve(import.meta.dir,'control/index.ts');
const allow=[{action:'*',resource:'*',effect:'allow'}];
async function lead(host:PrivateHost,permissions:unknown[]=allow){return unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions}));}
async function launch(host:PrivateHost,origin:string,source:string,title='Run session probe'){const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,tool:'ultracode_run',request:{title,source}}});expect(response.output.text,JSON.stringify(response)).toContain('Started workflow');return String(response.output.text);}
const sessions=async(host:PrivateHost)=>unwrap(await host.request('GET','/api/session')) as any[];
const messages=async(host:PrivateHost,id:string)=>unwrap(await host.request('GET','/api/session/'+id+'/context')) as any[];
async function until<T>(read:()=>Promise<T>,done:(value:T)=>boolean,label:string,tries=400){let value=await read();for(let i=0;i<tries&&!done(value);i++){await Bun.sleep(50);value=await read();}if(!done(value))throw Error('timed out waiting for '+label+': '+JSON.stringify(value).slice(0,2000));return value;}
const state=async(host:PrivateHost,origin:string)=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}}) as any).output.runs[0]?.state as string|undefined);

test('units run under one run session and the lead receives exactly one report',async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=await lead(host);
  // A loop that waits for each agent in turn gets the sequential advisory on launch and still runs unchanged.
  const text=await launch(host,origin.id,'const out=[];for(const label of ["First","Second"]){out.push(await agent("Return JSON",{label,agentType:"reader"}));}return out;');
  expect(text.startsWith('Sequential agents: 1 loop waits')).toBe(true);expect(text).toContain('parallel() or pipeline()');
  await until(()=>state(host,origin.id),s=>s==='succeeded','succeeded');
  const all=await sessions(host);const run=all.find(isRunSession),units=all.filter(isUnit);
  expect(run.parentID).toBe(origin.id);expect(run.title).toBe('Run session probe');expect(run.model).toEqual({providerID:'ultracode-relay',id:'relay',variant:'default'});
  expect(units).toHaveLength(2);for(const unit of units)expect(unit.parentID).toBe(run.id);
  const reports=await until(async()=>(await messages(host,origin.id)).filter(m=>m.type==='synthetic'),items=>items.some(isDelivery),'lead report');
  await Bun.sleep(1500);const settled=(await messages(host,origin.id)).filter(m=>m.type==='synthetic');
  // One completed host report from the run session; no per-unit reports and no legacy synthetic delivery.
  expect(settled.length,JSON.stringify(settled)).toBe(1);expect(reports[0].metadata.source).toBe('subagent');expect(reports[0].metadata.childID).toBe(run.id);expect(reports[0].text).toContain('Ultracode workflow completed.');
 }finally{await host.close();provider.close();}
},60000);

test('a unit permission ask is reachable from the lead family while the lead stays quiet',async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=await lead(host,[...allow,{action:'edit',resource:'*',effect:'ask'}]);provider.setTool('write',{path:'run-session-ask.txt',content:'approved'});
  expect(await launch(host,origin.id,'return await agent("write fixture",{label:"writer",agentType:"writer"});')).not.toContain('Sequential agents');
  const unit:any=await until(async()=>(await sessions(host)).find(isUnit),Boolean,'unit');
  const run=(await sessions(host)).find(isRunSession);expect(unit.parentID).toBe(run.id);expect(run.parentID).toBe(origin.id);
  const asks=await until(async()=>unwrap(await host.request('GET','/api/session/'+unit.id+'/permission')) as any[],items=>items.length>0,'ask');
  expect((await messages(host,origin.id)).filter(m=>m.type==='synthetic')).toHaveLength(0);
  await host.request('POST','/api/session/'+unit.id+'/permission/'+asks[0].id+'/reply',{decision:'once'});
  await until(()=>state(host,origin.id),s=>s==='succeeded','succeeded');
  expect(await Bun.file(resolve(host.directory,'run-session-ask.txt')).text()).toBe('approved');
  await until(async()=>(await messages(host,origin.id)).filter(isDelivery),items=>items.length===1,'one delivery');
 }finally{await host.close();provider.close();}
},60000);

for(const shutdown of ['crash','shutdown'] as const)test('restart re-drives the run session and still reports once after '+shutdown,async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=await lead(host);provider.setMode('hold');
  await launch(host,origin.id,'return await agent("Return JSON",{label:"Held",agentType:"reader"});');
  await until(async()=>provider.requests,n=>n>0,'unit request');
  const root=host.root;await host[shutdown]();provider.setMode('success');host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  await until(()=>state(host,origin.id),s=>s==='succeeded','succeeded');
  await until(async()=>(await messages(host,origin.id)).filter(isDelivery),items=>items.length===1,'one delivery');
  await Bun.sleep(1500);expect((await messages(host,origin.id)).filter(m=>m.type==='synthetic'&&m.metadata?.state!=='cancelled').filter(isDelivery)).toHaveLength(1);
  const runs=(await sessions(host)).filter(isRunSession);expect(runs).toHaveLength(1);
 }finally{await host.close();provider.close();}
},90000);

// Regression: OpenCode 2.7 holds a subagent report until its whole tree has no background work, so a command an agent
// left running held the finished workflow's result back from the lead until that command ended.
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const leftover='echo $$ > leftover.pid; exec sleep 45';
const leftovers:[string,boolean,string,Record<string,unknown>][]=[
 ['background',false,'shell',{command:leftover,description:'server',background:true}],
 ['background that only mentions persistent: true',false,'shell',{command:'# persistent: true\n'+leftover,description:'server',background:true}],
 ['persistent',true,'shell',{command:leftover,description:'server',background:true,persistent:true}],
 ['persistent from a Code Mode variable',true,'execute',{code:'const keep=true;return await tools.shell({command:'+JSON.stringify(leftover)+',description:"server",persistent:keep});'}],
];
for(const [name,persistent,tool,input] of leftovers)test('a command left running does not delay the result: '+name,async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin,baseURL:provider.url});let pid=0;
 try{
  // Before 2.7 the host neither holds reports nor knows the persistent option, so every command is left alone.
  const [major,minor]=(await host.request('GET','/api/info') as {version:string}).version.split('.').map(Number),holds=major!>2||minor!>=7;if(!holds&&tool==='execute')return;
  // A lead that asks before everything must not see a prompt for Ultracode's own cleanup.
  const origin=await lead(host,[...allow,{action:'opencode_session_interrupt',resource:'*',effect:'ask'}]);
  provider.setTool(tool,input);
  await launch(host,origin.id,'return await agent("start it",{label:"server",agentType:"writer"});');
  await until(()=>state(host,origin.id),s=>s==='succeeded','succeeded');const finished=Date.now();
  await until(async()=>(await messages(host,origin.id)).filter(isDelivery),items=>items.length===1,'one delivery');
  expect(Date.now()-finished).toBeLessThan(15000);
  pid=Number(await Bun.file(resolve(host.directory,'leftover.pid')).text());expect(pid).toBeGreaterThan(1);
  await Bun.sleep(1500);expect(alive(pid)).toBe(persistent||!holds);
  const reports=(await messages(host,origin.id)).filter(m=>m.type==='synthetic');expect(reports).toHaveLength(1);expect(reports[0].text).not.toContain('already reported');
  expect(unwrap(await host.request('GET','/api/permission/request'))).toEqual([]);
 }finally{if(pid>1&&alive(pid))process.kill(pid,'SIGKILL');await host.close();provider.close();}
},60000);

test('interrupting the run session stops the workflow',async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=await lead(host);provider.setMode('hold');
  await launch(host,origin.id,'return await agent("Return JSON",{label:"Held",agentType:"reader"});');
  await until(async()=>provider.requests,n=>n>0,'unit request');
  const run=(await sessions(host)).find(isRunSession);
  await host.request('POST','/api/session/'+run.id+'/interrupt');
  await until(()=>state(host,origin.id),s=>s==='stopped','stopped');
  provider.release();
 }finally{await host.close();provider.close();}
},60000);
