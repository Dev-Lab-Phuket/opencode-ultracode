import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
const allow=[{action:'*',resource:'*',effect:'allow'}];
// leadDelegation lists the "build" agent. Its edits are refused without a prompt (except saved workflow files), it gets
// the delegation instruction, and a writer workflow it launches still edits the project.
test('a delegating lead cannot edit project files, keeps workflow files, and its writer workflows still edit',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'lead-delegation-fixture/index.ts'),baseURL:provider.url});
 try{
  await mkdir(join(host.directory,'src'),{recursive:true});await mkdir(join(host.directory,'.opencode','workflows'),{recursive:true});
  const lead=async(agent:string)=>unwrap(await host.request('POST','/api/session',{agent,model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:allow}));
  const write=async(sessionID:string,path:string)=>{
   // retryTool: the mock answers with a tool call even when the session already holds an earlier tool result.
   provider.retryTool('write',{path,content:'written'});
   await host.request('POST','/api/session/'+sessionID+'/prompt',{id:'msg_'+randomUUID(),text:'write '+path});
   let asks=0;for(let i=0;i<100;i++){const pending=unwrap(await host.request('GET','/api/session/'+sessionID+'/permission'));asks+=pending.length;for(const ask of pending)await host.request('POST','/api/session/'+sessionID+'/permission/'+ask.id+'/reply',{decision:'reject'});const messages=unwrap(await host.request('GET','/api/session/'+sessionID+'/context')) as any[];if(messages.at(-1)?.type==='idle')break;await Bun.sleep(50);}
   return {asks,written:await Bun.file(join(host.directory,path)).exists()};
  };
  const delegating=await lead('build');
  expect(await write(delegating.id,'src/app.txt')).toEqual({asks:0,written:false});
  const transcript=JSON.stringify(unwrap(await host.request('GET','/api/session/'+delegating.id+'/message')));
  expect(transcript).toContain('LEAD_EDIT_DELEGATED');
  const system=JSON.stringify((provider.lastBody as any).messages.filter((m:any)=>m.role==='system'));
  expect(system).toContain('Ultracode lead delegation is on for you');
  expect(await write(delegating.id,'.opencode/workflows/fix.js')).toEqual({asks:0,written:true});
  // An agent that is not listed is unaffected and gets no instruction.
  const other=await lead('plan');
  expect(await write(other.id,'src/other.txt')).toEqual({asks:0,written:true});
  expect(JSON.stringify((provider.lastBody as any).messages.filter((m:any)=>m.role==='system'))).not.toContain('Ultracode lead delegation');
  // Writer workflows launched by the delegating lead still change project files.
  provider.setTool('write',{path:'src/from-writer.txt',content:'writer'});
  const launched:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:delegating.id,tool:'ultracode_run',request:{title:'Delegated writer',source:'return await agent("write the file",{label:"writer",agentType:"writer"});'}}});
  expect(launched.output.text,JSON.stringify(launched)).toContain('Started workflow');
  for(let i=0;i<300&&!await Bun.file(join(host.directory,'src','from-writer.txt')).exists();i++)await Bun.sleep(50);
  expect(await Bun.file(join(host.directory,'src','from-writer.txt')).exists()).toBe(true);
  expect(unwrap(await host.request('GET','/api/session/'+delegating.id+'/permission'))).toEqual([]);
 }finally{await host.close();provider.close();}
},90000);
