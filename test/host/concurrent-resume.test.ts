import {expect,test} from 'bun:test';
import {resolve,join} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isDelivery} from './sessions';
const unwrap=(v:any)=>v?.data??v;
test('two concurrent worktree runs both resume after one graceful restart',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'control/index.ts');let host=await PrivateHost.start({plugin,baseURL:provider.url});
 try{
  async function git(...args:string[]){const p=Bun.spawn(['git','-C',host.directory,...args],{stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);}
  await git('init');await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
  const worktrees=[join(host.directory,'one'),join(host.directory,'two')];for(const [i,path] of worktrees.entries())await git('worktree','add','-b','fixture-'+i,path);
  const origins=[];provider.setMode('hold');
  for(const directory of worktrees){const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));origins.push(origin.id);const result:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{source:'return await agent("Return JSON",{label:"Read",agentType:"reader"});'}}});expect(result.output.text).toContain('Started workflow');}
  // Wait on the actual condition: under parallel host workers, child admission can exceed a fixed 7.5 s window.
  for(let i=0;i<600&&provider.requests<2;i++)await Bun.sleep(50);expect(provider.requests).toBe(2);
  const root=host.root;await host.shutdown();provider.setMode('success');host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  for(const origin of origins){let view:any;for(let i=0;i<250;i++){view=(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin}}) as any).output;if(['succeeded','failed','needs_attention'].includes(view.runs[0]?.state))break;await Bun.sleep(50);}expect(view.runs[0].state,JSON.stringify(view)).toBe('succeeded');let deliveries:any[]=[];for(let i=0;i<400;i++){const history=unwrap(await host.request('GET','/api/session/'+origin+'/context'));deliveries=history.filter(isDelivery);if(deliveries.length)break;await Bun.sleep(50);}expect(deliveries).toHaveLength(1);}
 }finally{await host.close();provider.close();}
},60000);
