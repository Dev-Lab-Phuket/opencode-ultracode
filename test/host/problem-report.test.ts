import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
// Unattended agents cannot ask questions. The registered tool must reach owned agents without a permission prompt,
// stay out of the lead's tool list, and its reports must reach the completion and inspect.
test('workflow agents report problems through the registered tool; the lead sees them and cannot call it',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(tool:string,request:unknown)=>(await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as any).output;
  // The lead is not an owned session, so a direct call is refused and nothing is journaled.
  expect((await invoke('report_problem',{kind:'tool',summary:'lead call'})).error).toContain('PROBLEM_REPORT_UNOWNED');
  const seen:any[]=[];provider.setResponder(body=>{seen.push(body);return (body.messages??[]).some((m:any)=>m.role==='tool')?{}:{tool:{name:'report_problem',input:{kind:'credentials',summary:'TEST_TOKEN is rejected by the fixture service',detail:'HTTP 401'}}};});
  const launched=await invoke('ultracode_run',{title:'Problem report',source:'const r=await agent("Use the fixture service",{label:"probe",agentType:"writer"});return {done:r!==null};'});
  expect(launched.text,JSON.stringify(launched)).toContain('Started workflow');
  let id='';for(let i=0;i<300;i++){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});id=view.output.runs[0]?.id;if(view.output.runs[0]?.state==='succeeded'&&view.output.runs[0]?.result)break;await Bun.sleep(30);}
  const inspected=JSON.parse((await invoke('ultracode_control',{action:'inspect',id})).text);
  expect(inspected.run.state).toBe('succeeded');
  expect(inspected.problemReports).toEqual([{kind:'credentials',summary:'TEST_TOKEN is rejected by the fixture service',detail:'HTTP 401',source:inspected.agents[0].agentId}]);
  expect(unwrap(await host.request('GET','/api/session/'+origin.id+'/permission'))).toEqual([]);
  // The agent's request listed the tool, the instruction for it and the resource signal.
  const first=seen[0];expect(first.tools.map((t:any)=>t.function?.name)).toContain('report_problem');
  const system=JSON.stringify(first.messages.filter((m:any)=>m.role==='system'));expect(system).toContain('call report_problem once');expect(system).toContain('Resources:');
  // The run settles before its completion text is sent, so wait for the delivery instead of reading once.
  let completion='';for(const deadline=Date.now()+10000;Date.now()<deadline&&!completion.includes('Problems reported by agents');await Bun.sleep(30))completion=JSON.stringify(unwrap(await host.request('GET','/api/session/'+origin.id+'/message')));
  expect(completion).toContain('Problems reported by agents');
 }finally{await host.close();provider.close();}
},60000);
