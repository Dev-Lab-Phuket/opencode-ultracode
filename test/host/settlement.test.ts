import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('single input with many tool turns settles and repairs schema',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{
 const git=async(args:string[])=>{const p=Bun.spawn(['git',...args],{cwd:host.directory,stdout:'pipe',stderr:'pipe'});expect(await p.exited,await new Response(p.stderr).text()).toBe(0);};await git(['init']);await git(['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-m','fixture']);const workspace=resolve(host.directory,'.slim/worktrees/writer');await git(['worktree','add','-b','writer',workspace]);
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:workspace},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
 let turns=0;provider.setResponder(()=>{if(++turns<92){provider.retryTool("read",{path:"opencode.json"});return {tool:{name:"read",input:{path:"opencode.json"}}};}return {text:JSON.stringify({ok:turns===92?"invalid":true})};});
 const r:any=await host.request("POST","/api/rpc/ultracode.control.fixture/invoke",{input:{origin:origin.id,tool:"ultracode_run",request:{source:'return await agent("Return ok",{agentType:"writer",schema:{type:"object",required:["ok"],properties:{ok:{type:"boolean"}}}});'}}});expect(r.output.error,JSON.stringify(r)).toBeUndefined();
 for(let i=0;i<500&&provider.requests<5;i++)await Bun.sleep(10);expect(provider.requests).toBeGreaterThanOrEqual(5);
 await host.request("POST","/api/rpc/ultracode.shared.fixture/dispose",{input:{}});
 let run:any;for(let i=0;i<500;i++){const r:any=await host.request("POST","/api/rpc/ultracode.view.v1/snapshot",{input:{sessionID:origin.id}});run=r.output.runs[0];if(run?.state==="succeeded")break;await Bun.sleep(30);}
 expect(run?.state,JSON.stringify(run)).toBe("succeeded");expect(run.result).toEqual({ok:true});
 const transcript:any[]=unwrap(await host.request("GET","/api/session/"+run.agents[0].sessionID+"/context"));expect(transcript.filter(m=>m.type==="user")).toHaveLength(2);expect(transcript.filter(m=>m.type==="assistant").length).toBeGreaterThan(91);expect(transcript.at(-1).type).toBe("idle");
 }finally{await host.close();provider.close();}
},60000);
