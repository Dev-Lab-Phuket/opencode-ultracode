import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('verifier plugin shell exception leaves mutation tools denied',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});
 try{for(const tool of ['fixture_shell','fixture_patch','fixture_edit','edit']){
 provider.setTool('execute',{code:'const found=search({query:'+JSON.stringify(tool)+'}); if('+JSON.stringify(tool)+'==="fixture_patch") { if(JSON.stringify(found).includes("fixture_patch")) throw Error("PATCH_VISIBLE"); } return await tools['+JSON.stringify(tool)+']({})'});
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory}}));
 const p={runId:'verifier',ordinal:1,attemptId:crypto.randomUUID(),sessionId:'ses_'+crypto.randomUUID(),inputId:'msg_'+crypto.randomUUID(),epoch:1,spec:{label:'verify',role:'verifier',prompt:'fixture'}};
 const roles={verifier:{base:'reader',deny:['fixture_patch','fixture_edit'],allow:['fixture_shell'],permissions:[{action:'fixture_shell',effect:'allow'}]}};
 const result=(await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op:'registered-start',origin:origin.id,prepared:p,rules:[],roles}}) as any).output;expect(result.error).toBeUndefined();
 let terminal=false;for(let i=0;i<200;i++){if(unwrap(await host.request('GET','/api/session/'+p.sessionId)).outcome){terminal=true;break;}await Bun.sleep(20);}expect(terminal).toBe(true);
 const messages=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/message'));const transcript=JSON.stringify(messages);expect(transcript.includes('PLUGIN_EFFECT:'+tool)).toBe(tool==='fixture_shell');const outputs=messages.flatMap((m:any)=>m.content??[]).filter((c:any)=>c.type==='tool').map((c:any)=>JSON.stringify(c.state.content));expect(outputs.join('')).not.toContain('PATCH_VISIBLE');
 }}finally{await host.close();provider.close();}
},20000);
