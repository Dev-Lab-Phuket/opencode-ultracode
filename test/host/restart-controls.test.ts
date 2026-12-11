import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
import {Store} from '../../src/storage/store';
import {isUnit} from './sessions';
const plugin=resolve(import.meta.dir,'control/index.ts');
async function invoke(host:PrivateHost,origin:string,request:any,tool='ultracode_control'){return (await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin,tool,request}}) as any).output;}
async function snapshot(host:PrivateHost,origin:string){return (await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}}) as any).output;}
async function state(host:PrivateHost,origin:string,wanted:string){let view:any;for(let i=0;i<200;i++){view=await snapshot(host,origin);if(view.runs[0]?.state===wanted)return view;await Bun.sleep(50);}throw Error(JSON.stringify(view));}
for(const control of ['pause','stop'] as const)test(control+' stays settled after graceful restart',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  if(control==='pause'){
   provider.setMode('hold');await invoke(host,origin.id,{source:'return await agent("Return JSON",{label:"Read",agentType:"reader"});'},'ultracode_run');
   for(let i=0;i<150&&!provider.requests;i++)await Bun.sleep(50);
   const view=await snapshot(host,origin.id);expect((await invoke(host,origin.id,{action:'pause',id:view.runs[0].id})).error).toBeUndefined();provider.setMode('success');
   // The active call can finish; pausing never cancels it.
   const sessions=unwrap(await host.request('GET','/api/session'));const child=sessions.find(isUnit);
   await host.request('POST','/api/session/'+child.id+'/interrupt');
  }else{
   provider.setMode('hold');const launched=await invoke(host,origin.id,{source:'return await agent("hold");'},'ultracode_run');expect(launched.error).toBeUndefined();
   for(let i=0;i<150&&!provider.requests;i++)await Bun.sleep(30);const view=await snapshot(host,origin.id);expect((await invoke(host,origin.id,{action:'stop',id:view.runs[0].id})).error).toBeUndefined();
  }
  const wanted=control==='pause'?'paused':'stopped';await state(host,origin.id,wanted);const requests=provider.requests,root=host.root;await host.shutdown();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  expect((await snapshot(host,origin.id)).runs[0].state).toBe(wanted);await Bun.sleep(200);expect(provider.requests).toBe(requests);
 }finally{await host.close();provider.close();}
},60000);
test('automatic recovery stops at the configured limit with an actionable reason',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));provider.setMode('hold');
  await invoke(host,origin.id,{source:'return await agent("Return JSON",{label:"Read",agentType:"reader"});'},'ultracode_run');
  for(let i=0;i<150&&!provider.requests;i++)await Bun.sleep(50);
  const root=host.root,directory=host.directory;await host.shutdown();const store=await Store.open(directory,root+'/ultracode-control');store.acquire();try{const row=store.db.query('SELECT id FROM runs').get() as {id:string};store.transaction(()=>{for(let count=1;count<=32;count++)store.event(row.id,'AutoResumed',{count,message:'Resumed after restart'});});}finally{store.release();store.close();}host=await PrivateHost.start({root,plugin,baseURL:provider.url});
   const view=await state(host,origin.id,'failed');expect(view.runs[0].error).toContain('RESTART_CRASH_LOOP');
 }finally{await host.close();provider.close();}
},60000);
