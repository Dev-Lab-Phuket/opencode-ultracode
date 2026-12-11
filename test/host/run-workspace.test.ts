import {expect,test} from 'bun:test';
import {join,resolve} from 'node:path';
import {mkdir,realpath} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import type {RoadmapSummary,SidebarRoadmapList} from '../../src/roadmap/views';
import {mockProvider} from './mock-provider';
import {git} from '../../src/workspaces/git';
import {isDelivery} from './sessions';

const plugin=resolve(import.meta.dir,'control/index.ts');
const unwrap=<T>(value:unknown):T=>(value as {data?:T}).data??value as T;
interface ToolOutput {text?:string;error?:string}
interface RunView {id:string;state:string;workspace:string;branch:string|null;retryCount:number;agents:{sessionID:string}[]}
async function rpc<T>(host:PrivateHost,name:string,input:unknown):Promise<T>{return (await host.request('POST','/api/rpc/'+name,{input}) as {output:T}).output;}
async function run(host:PrivateHost,origin:string,request:unknown){return rpc<ToolOutput>(host,'ultracode.control.fixture/invoke',{origin,tool:'ultracode_run',request});}
async function runs(host:PrivateHost,sessionID:string){return (await rpc<{runs:RunView[]}>(host,'ultracode.view.v1/snapshot',{sessionID})).runs;}
async function until<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,label:string):Promise<T>{for(let i=0;i<400;i++){const value=await read();if(ready(value))return value;await Bun.sleep(30);}throw Error('Timed out waiting for '+label);}

test('runs in a linked worktree use it for agents, branch display, roadmap verification and retries',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});
  await git(host.directory,'init','-b','main');await git(host.directory,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','base');
  const trackA=join(host.root,'track-a'),trackB=join(host.root,'track-b');
  await git(host.directory,'worktree','add','-b','track-a',trackA);await git(host.directory,'worktree','add','-b','track-b',trackB);
  const lead=unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const expected=await realpath(trackA);

  // Unrelated directories are refused before any proposal.
  const outside=join(host.root,'outside');await mkdir(outside);
  const refused=await run(host,lead.id,{title:'Outside',source:'return 1;',workspace:outside});expect(refused.error).toContain('linked worktree of the same repository');expect(await runs(host,lead.id)).toEqual([]);

  // Agents run in the track worktree, attached under the run session, which moves there before any agent starts.
  // Regression: worktree-run agents were created without a parent and did not appear under the run session.
  provider.setMode('success');
  expect((await run(host,lead.id,{title:'Track agent',source:'return await agent("inspect the track");',workspace:trackA})).error).toBeUndefined();
  const agentRun=await until(()=>runs(host!,lead.id),items=>items.some(r=>r.state==='succeeded'),'track agent run').then(items=>items.find(r=>r.state==='succeeded')!);
  expect(agentRun.workspace).toBe(expected);expect(agentRun.branch).toBe('track-a');
  const child=unwrap<{location:{directory:string};parentID?:string;metadata:{ultracode:{detached:boolean}}}>(await host.request('GET','/api/session/'+agentRun.agents[0]!.sessionID));
  const runSession=unwrap<{id:string;parentID?:string;location:{directory:string};metadata:{ultracodeRun?:unknown}}>(await host.request('GET','/api/session/'+child.parentID));
  expect(await realpath(child.location.directory)).toBe(expected);expect(child.metadata.ultracode.detached).toBe(false);
  expect(runSession.metadata.ultracodeRun).toBeDefined();expect(runSession.parentID).toBe(lead.id);expect(await realpath(runSession.location.directory)).toBe(expected);

  // Roadmap auto-verification records the track branch, not the lead checkout's branch.
  const requests=provider.requests;
  const roadmapPlan={title:'Parallel tracks',milestones:[{id:'a',title:'Track A',goal:'Build A',acceptance:['A works'],dependsOn:[]},{id:'b',title:'Track B',goal:'Build B',acceptance:['B works'],dependsOn:[]}]};
  const envelope=(acceptance:string,exitCode:number)=>'return '+JSON.stringify({roadmapVerification:{summary:'Track checks',acceptance:[acceptance],checks:[{command:'bun test',exitCode}]}})+';';
  expect((await run(host,lead.id,{title:'Track A',source:envelope('A works',1),workspace:trackA,roadmapPlan,milestoneId:'a'})).error).toBeUndefined();
  const roadmapId=(await rpc<SidebarRoadmapList>(host,'ultracode.roadmaps/list',{sessionId:lead.id})).selectedRoadmapId!;
  const get=()=>rpc<RoadmapSummary>(host!,'ultracode.roadmap/request',{sessionId:lead.id,operation:'get',roadmapId});
  let roadmap=await until(get,r=>r.milestones[0]!.status==='unstable','failed track check');const stable=roadmap.milestones[0]!.latestRunIds[0]!;

  // A milestone run that succeeds without a verification envelope is listed in its own completion checkpoint.
  expect((await run(host,lead.id,{title:'Track B work',source:'return {implemented:true};',workspace:trackB,milestoneId:'b'})).error).toBeUndefined();
  const deliveries=async()=>unwrap<any[]>(await host!.request('GET','/api/session/'+lead.id+'/context')).filter(isDelivery).map(m=>JSON.stringify(m));
  const delivered=await until(deliveries,items=>items.some(t=>t.includes('# Track B work')),'checkpoint delivery');
  expect(delivered.find(t=>t.includes('# Track A'))).not.toContain('Roadmap awaiting verification');// A failing envelope settles its own milestone.
  expect(delivered.find(t=>t.includes('# Track B work'))).toContain('not verified: b.');
  roadmap=await until(get,r=>r.milestones[1]!.status==='implemented','implemented track b');

  // A retry stays in its original worktree; naming another workspace is refused.
  const moved=await run(host,lead.id,{resumeFromRunId:stable,source:envelope('A works',0),workspace:trackB});expect(moved.error).toContain('RESUME_WORKSPACE_MISMATCH');
  expect((await run(host,lead.id,{resumeFromRunId:stable,source:envelope('A works',0)})).error).toBeUndefined();
  roadmap=await until(get,r=>r.milestones[0]!.status==='verified','verified track retry');
  expect(roadmap.milestones[0]!.branch).toBe('track-a');expect(roadmap.milestones[0]!.commit).toBe(await git(trackA,'rev-parse','HEAD'));
  const retried=(await runs(host,lead.id)).find(r=>r.id===stable)!;expect(retried.workspace).toBe(expected);expect(retried.retryCount).toBe(1);

  // A second track verifies on its own branch at the same time as the lead checkout stays on main.
  const untracked=await run(host,lead.id,{title:'Untracked probe',source:'return 1;',workspace:trackB});expect(untracked.text).toContain('Not tracked on roadmap "Parallel tracks"');
  expect((await run(host,lead.id,{title:'Track B',source:envelope('B works',0),workspace:trackB,milestoneId:'b'})).error).toBeUndefined();
  roadmap=await until(get,r=>r.milestones[1]!.status==='verified','verified second track');expect(roadmap.milestones[1]!.branch).toBe('track-b');
  expect(await git(host.directory,'symbolic-ref','--short','HEAD')).toBe('main');expect(provider.requests).toBe(requests);
 }finally{try{await host?.close();}finally{provider.close();}}
},90000);
