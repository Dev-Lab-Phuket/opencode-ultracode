import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {readdir,unlink} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('failed verifier receipts survive completed run and host restart in inspect and digest file',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
 const receipt={command:'bun test regression',exitCode:7,outputExcerpt:'expected synchronized state; received stale state'};
 provider.setResponse(JSON.stringify({passed:false,failures:[receipt]}));
 const invoke=async(request:unknown)=>{const result:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_control',request}});expect(result.output.error,JSON.stringify(result)).toBeUndefined();return JSON.parse(result.output.text);};
 const launched:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{roadmapPlan:{title:'Verifier persistence',milestones:[{id:'verify',title:'Verify',goal:'Retain failed verifier receipts',acceptance:['Receipts survive restart'],dependsOn:[]}]},milestoneId:'verify',source:'await agent("Read-only verification: return JSON failures with command, exitCode, outputExcerpt",{label:"verify",agentType:"verifier"}); return {status:"unstable",failures:[{command:"bun run acceptance",exitCode:2,outputExcerpt:"acceptance mismatch"}]};'}}});expect(launched.output.error).toBeUndefined();
 let id='';for(let i=0;i<200;i++){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});id=view.output.runs[0]?.id;if(view.output.runs[0]?.state==='succeeded'&&view.output.runs[0]?.result)break;await Bun.sleep(30);}
 const assertEvidence=async()=>{const inspected=await invoke({action:'inspect',id});expect(inspected.run.state).toBe('succeeded');expect(inspected.verificationFailures).toContainEqual({...receipt,source:inspected.agents[0].agentId});expect(inspected.verificationFailures).toContainEqual({command:'bun run acceptance',exitCode:2,outputExcerpt:'acceptance mismatch',source:'workflow'});expect(inspected.result.text).toContain('verificationFailures');const list=await invoke({action:'roadmap',input:{operation:'list'}}),roadmapId=list.roadmaps[0].id;expect(list.roadmaps[0]).not.toHaveProperty('milestones');const summary=await invoke({action:'roadmap',input:{operation:'get',roadmapId}});expect(summary.milestones[0]).not.toHaveProperty('evidence');const detail=await invoke({action:'roadmap',input:{operation:'get',roadmapId,milestoneId:'verify'}});expect(detail.milestone.evidence.some((e:any)=>e.kind==='run_succeeded'&&e.runId===id)).toBe(true);return inspected;};
 await assertEvidence();const project=join(host.root,'ultracode-control',(await readdir(join(host.root,'ultracode-control')))[0]!);const digest=join(project,'digests','run-'+id+'.md');
 const assertDigest=async()=>{let text='';for(let i=0;i<200;i++){text=await Bun.file(digest).text().catch(()=> '');if(text.includes(receipt.outputExcerpt))break;await Bun.sleep(30);}for(const value of [receipt.command,'"exitCode":7',receipt.outputExcerpt,'bun run acceptance','acceptance mismatch'])expect(text).toContain(value);};
 await assertDigest();const root=host.root;await host.shutdown();await unlink(digest);host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});await assertEvidence();await assertDigest();
 }finally{await host.close();provider.close();}
},30000);
