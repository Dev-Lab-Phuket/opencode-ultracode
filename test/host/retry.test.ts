import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('sidebar retry action relaunches a stopped run as the next attempt of the same workflow',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const snapshot=async()=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs;
  const settle=async(done:(run:any)=>boolean)=>{let runs:any[]=[];for(let i=0;i<300;i++){runs=await snapshot();if(runs[0]&&done(runs[0]))return runs;await Bun.sleep(30);}throw Error('not settled: '+JSON.stringify(runs[0]));};
  provider.setMode('hold');
  await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Retry me',source:'return await agent("hold",{label:"work",agentType:"reader"});'}}});
  const id=(await settle(run=>run.agents.length>0)).at(0).id;
  const early=await host.response('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID:origin.id,action:'retry',id}});expect(early.ok).toBe(false);
  await host.request('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID:origin.id,action:'stop',id}});
  await settle(run=>run.state==='stopped');
  provider.setMode('success');
  const retried=await host.request('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID:origin.id,action:'retry',id}}) as any;expect(retried.output.text).toBe('Retry requested.');
  const runs=await settle(run=>run.state==='succeeded');
  expect(runs).toHaveLength(1);expect(runs[0].id).toBe(id);expect(runs[0].title).toBe('Retry me');expect(runs[0].retryCount).toBe(1);
  // A fresh launch with the title of a stopped run from the same session continues that workflow.
  const invoke=async(request:unknown)=>((await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request}})) as any).output;
  provider.setMode('hold');expect((await invoke({title:'Linked',source:'return await agent("hold",{label:"work",agentType:"reader"});'})).error).toBeUndefined();
  const linkedId=(await settle(run=>run.title==='Linked'&&run.agents.length>0))[0].id;
  await host.request('POST','/api/rpc/ultracode.actions.v1/request',{input:{sessionID:origin.id,action:'stop',id:linkedId}});await settle(run=>run.state==='stopped');
  provider.setMode('success');const relaunch=await invoke({title:'Linked',source:'return await agent("again",{label:"work",agentType:"reader"});'});expect(JSON.stringify(relaunch)).toContain('continues it instead of starting a new one');
  const linked=await settle(run=>run.title==='Linked'&&run.state==='succeeded');expect(linked.filter((run:any)=>run.title==='Linked')).toHaveLength(1);expect(linked[0].id).toBe(linkedId);expect(linked[0].retryCount).toBe(1);
  // A bare resumeFromRunId reuses the stored script and args.
  expect(JSON.stringify(await invoke({resumeFromRunId:linkedId}))).toContain('(attempt 3)');
  const bare=await settle(run=>run.title==='Linked'&&run.retryCount===2&&run.state==='succeeded');expect(bare[0].id).toBe(linkedId);
 }finally{await host.close();provider.close();}
},30000);
