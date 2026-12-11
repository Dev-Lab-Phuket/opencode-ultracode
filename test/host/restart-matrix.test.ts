import {expect,test} from 'bun:test';
import {git} from '../../src/workspaces/git';
const textOf=(body:any)=>(body.messages??[]).filter((m:any)=>m.role==='user').map((m:any)=>typeof m.content==='string'?m.content:JSON.stringify(m.content)).join(' ');
import {resolve,join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v;
for(const shutdown of ['crash','shutdown'] as const)for(const role of ['reader','writer','external-writer'])test('standalone restart matrix '+shutdown+' '+role,async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setMode('hold');const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Matrix',source:'const value=await agent("fixture",{label:"matrix",agentType:"'+(role==='reader'?'reader':'writer')+'"});return {handled:true,value};'}}});expect(response.output.error).toBeUndefined();
  for(let i=0;i<200&&provider.requests===0;i++)await Bun.sleep(25);expect(provider.requests).toBeGreaterThan(0);
  let before:any[]=[];for(let i=0;i<200;i++){before=unwrap(await host.request("GET","/api/session")).filter(isUnit);if(before.length)break;await Bun.sleep(25);}expect(before).toHaveLength(1);
  const root=host.root;await host[shutdown]();if(role==='external-writer')await writeFile(join(host.directory,'external.txt'),'external change during interruption');provider.release();host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
  let view:any;for(let i=0;i<400;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output;if(['succeeded','failed','needs_attention'].includes(view.runs[0]?.state))break;await Bun.sleep(25);}expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');
  const after=unwrap(await host.request("GET","/api/session")).filter(isUnit);expect(after).toHaveLength(1);
   const inspect:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,request:{action:'inspect',id:view.runs[0].id}}});expect(inspect.output.error).toBeUndefined();if(role==='external-writer')expect(await Bun.file(join(host.directory,'external.txt')).text()).toBe('external change during interruption');
 }finally{await host.close();provider.close();}
},60000);
