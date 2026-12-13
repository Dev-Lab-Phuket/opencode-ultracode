import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {writeFile,mkdir} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {git} from '../../src/workspaces/git';
const unwrap=(v:any)=>v?.data??v;
test('isolated parallel writers retain dirty worktrees, clean worktrees keep branches, replay creates none',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  await git(host.directory,'init');await git(host.directory,'config','user.email','test@example.invalid');await git(host.directory,'config','user.name','Test');await writeFile(join(host.directory,'same.txt'),'base');await git(host.directory,'add','.');await git(host.directory,'commit','-m','base');
  await writeFile(join(host.directory,'.gitignore'),'.env\nignored/\n');await writeFile(join(host.directory,'.worktreeinclude'),'.env\n**/ignored/*.txt\nsame.txt\n');await mkdir(join(host.directory,'ignored'));await writeFile(join(host.directory,'.env'),'local config');await writeFile(join(host.directory,'ignored','setup.txt'),'generated');await writeFile(join(host.directory,'ignored','skip.bin'),'skip');await git(host.directory,'add','.gitignore','.worktreeinclude');await git(host.directory,'commit','-m','include local setup');
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  async function invoke(request:any,tool='ultracode_run'){const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});expect(response.output.error,JSON.stringify(response)).toBeUndefined();return response.output.text;}
  async function launch(source:string,extra:any={}){await invoke({source,title:'Isolation',...extra});let run:any;for(let i=0;i<500;i++){const snapshot:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});run=snapshot.output.runs[0];if(run?.state==='succeeded'&&!run.isolations.some((r:any)=>r.state==='active'))break;await Bun.sleep(30);}expect(run?.state,JSON.stringify(run)).toBe('succeeded');return run;}
  provider.setTool('write',{path:'same.txt',content:'isolated edit'});
  const source='return await parallel([()=>agent("first",{isolation:"worktree"}),()=>agent("second",{isolation:"worktree"})]);';
  const dirty=await launch(source);expect(dirty.result.every((r:any)=>typeof r==='string'),JSON.stringify(dirty)).toBe(true);expect(dirty.isolations).toHaveLength(2);
  expect(new Set(dirty.isolations.map((r:any)=>r.workspace)).size).toBe(2);expect(new Set(dirty.isolations.map((r:any)=>r.branch)).size).toBe(2);
  for(const r of dirty.isolations){expect(r.state).toBe('retained');expect(r.reason).toContain('uncommitted');expect(await Bun.file(join(r.workspace,'same.txt')).text()).toBe('isolated edit');expect(r.workspace).toContain('agent-worktrees');}
  for(const r of dirty.isolations){expect(r.copied).toEqual(['.env','ignored/setup.txt']);expect(await Bun.file(join(r.workspace,'.env')).text()).toBe('local config');expect(await Bun.file(join(r.workspace,'ignored','setup.txt')).text()).toBe('generated');expect(await Bun.file(join(r.workspace,'ignored','skip.bin')).exists()).toBe(false);}
  expect(await Bun.file(join(host.directory,'same.txt')).text()).toBe('base');expect(await git(host.directory,'remote')).toBe('');
  for(const a of dirty.agents){const child=unwrap(await host.request('GET','/api/session/'+a.sessionID));expect(child.parentID).toBeUndefined();expect(child.metadata.workflow.unitId).toBe(a.attempts.at(-1).attemptId);expect(dirty.isolations.some((r:any)=>r.workspace===child.location.directory)).toBe(true);}
  const inspected=await invoke({action:'inspect',id:dirty.id},'ultracode_control');expect(inspected).toContain(dirty.isolations[0].workspace);
  expect(inspected).toContain('ignored/setup.txt');
  const before=await git(host.directory,'worktree','list','--porcelain');const replay=await launch(source,{resumeFromRunId:dirty.id});expect(replay.result).toEqual(dirty.result);expect(await git(host.directory,'worktree','list','--porcelain')).toBe(before);
  provider.setMode('success');
  const clean=await launch('return await agent("clean",{isolation:"worktree"});');expect(clean.isolations[0].state).toBe('removed');expect(await Bun.file(join(clean.isolations[0].workspace,'same.txt')).exists()).toBe(false);expect(await git(host.directory,'rev-parse',clean.isolations[0].branch)).toBe(await git(host.directory,'rev-parse','HEAD'));
  provider.setTool('shell',{command:'touch guard-ran.txt; git push origin HEAD',description:'attempt forbidden push'});
  const pushed=await launch('return await agent("try push",{isolation:"worktree"});');
  const transcript:any=unwrap(await host.request('GET','/api/session/'+pushed.agents[0].sessionID+'/context'));
  const pushTool=transcript.flatMap((m:any)=>m.content??[]).find((c:any)=>c.type==='tool'&&c.name==='shell');
  expect(pushTool.state.status).toBe('error');expect(pushTool.executed).not.toBe(true);
  expect(pushed.result).toBeNull();
  expect(pushed.agents[0].attempts.at(-1).error).toMatchObject({code:'AGENT_TOOLS_REFUSED',message:expect.stringMatching(/shell \((PERMISSION_REJECTED|ISOLATION_PUSH_PROHIBITED)\)/)});
  expect(pushed.isolations[0].state).toBe('removed');
  expect(await Bun.file(join(pushed.isolations[0].workspace,'guard-ran.txt')).exists()).toBe(false);
  provider.setMode('hold');const other=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  await invoke({source:'return await agent("one",{isolation:"worktree"});'});await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:other.id,tool:'ultracode_run',request:{source:'return await agent("two",{isolation:"worktree"});'}}});
  const running:any[]=[];for(const id of [origin.id,other.id]){let r:any;for(let i=0;i<300;i++){const s:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:id}});r=s.output.runs[0];if(r?.isolations?.length&&r.agents[0]?.sessionID)break;await Bun.sleep(30);}running.push(r);}
  expect(running[0].isolations[0].workspace).not.toBe(running[1].isolations[0].workspace);expect(running[0].isolations[0].branch).not.toBe(running[1].isolations[0].branch);for(const r of running)await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:r.originSessionID,tool:'ultracode_control',request:{action:'stop',id:r.id}}});
 }finally{await host.close();provider.close();}
},60000);
