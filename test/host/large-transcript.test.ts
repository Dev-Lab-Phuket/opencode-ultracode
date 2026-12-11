import {test,expect} from 'bun:test';import {resolve,join} from 'node:path';import {stat} from 'node:fs/promises';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
// Regression: a child transcript larger than the 1 MiB journal limit made every inspection throw JSON_SIZE,
// so the agent's real result was lost as RECONCILIATION_UNKNOWN and the run still reported success.
test('agent with a transcript larger than the journal limit settles with its real result',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setTool('write',{path:'large.txt',content:'x'.repeat(1_200_000)});
  await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Large',source:'return await agent("write the file",{label:"big",agentType:"writer"});'}}});
  let run:any;for(let i=0;i<500;i++){run=((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs[0];if(['succeeded','failed'].includes(run?.state))break;await Bun.sleep(30);}
  expect((await stat(join(host.directory,'large.txt'))).size).toBe(1_200_000);
  expect(run?.state,JSON.stringify(run?.agents?.[0]?.attempts)).toBe('succeeded');
  expect(run.agents[0].attempts.every((a:any)=>!a.error)).toBe(true);
 }finally{await host.close();provider.close();}
},60000);
