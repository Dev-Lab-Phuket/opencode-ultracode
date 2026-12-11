import {test,expect} from 'bun:test';
import {resolve} from 'node:path';import {randomUUID} from 'node:crypto';
import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('pinned native lost permission cannot be reasked by stable prompt retry; explicit fresh attempt reevaluates policy',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'permission-recovery-fixture/index.ts'),baseURL:provider.url});
 try{
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'ask'}],location:{directory:host.directory}}));
 const p={runId:'permission-proof',ordinal:1,epoch:1,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID(),spec:{label:'write',role:'writer',prompt:'bounded fixture'}};
 provider.setTool('write',{path:'recovery.txt',content:'approved new attempt'});
 await host.request('POST','/api/rpc/permission.recovery/start',{input:{origin:origin.id,p}});
 let asks:any[]=[];for(let i=0;i<100;i++){asks=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'));if(asks.length)break;await Bun.sleep(50);}expect(asks.length).toBe(1);const lostID=asks[0].id;expect(await Bun.file(resolve(host.directory,'recovery.txt')).exists()).toBe(false);const count=provider.requests;const root=host.root;await host.crash();
 host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'permission-recovery-fixture/index.ts'),baseURL:provider.url});expect(unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'))).toEqual([]);expect(provider.requests).toBe(count);
 expect((await host.response('POST','/api/session/'+p.sessionId+'/permission/'+lostID+'/reply',{decision:'once'})).status).toBe(404);
 const admission=unwrap(await host.request('POST','/api/session/'+p.sessionId+'/prompt',{id:p.inputId,text:p.spec.prompt,resume:true}));expect(admission.id).toBe(p.inputId);await Bun.sleep(250);
 expect(unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'))).toEqual([]);expect(provider.requests).toBe(count);expect(await Bun.file(resolve(host.directory,'recovery.txt')).exists()).toBe(false);
 const history=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(1);expect(JSON.stringify(history)).toContain('"executed":false');
 // Explicit operator alternative: preserve original unknown; new owned attempt with fresh IDs and current policy.
 await host.request('POST','/api/session/'+p.sessionId+'/interrupt');
 const denied={...p,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID()};await host.request('PATCH','/api/session/'+origin.id,{permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'deny'}]});
 await host.request('POST','/api/rpc/permission.recovery/start',{input:{origin:origin.id,p:denied}});await Bun.sleep(200);expect(await Bun.file(resolve(host.directory,'recovery.txt')).exists()).toBe(false);expect(unwrap(await host.request('GET','/api/session/'+denied.sessionId+'/permission'))).toEqual([]);
 const fresh={...p,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID()};await host.request('PATCH','/api/session/'+origin.id,{permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'ask'}]});
 await host.request('POST','/api/rpc/permission.recovery/start',{input:{origin:origin.id,p:fresh}});
 let newAsks:any[]=[];for(let i=0;i<100;i++){newAsks=unwrap(await host.request('GET','/api/session/'+fresh.sessionId+'/permission'));if(newAsks.length)break;await Bun.sleep(50);}expect(newAsks.length).toBe(1);expect(newAsks[0].id).not.toBe(lostID);expect(await Bun.file(resolve(host.directory,'recovery.txt')).exists()).toBe(false);
 for(let i=0;i<100;i++){const requests=unwrap(await host.request('GET','/api/session/'+fresh.sessionId+'/permission'));for(const ask of requests)await host.request('POST','/api/session/'+fresh.sessionId+'/permission/'+ask.id+'/reply',{decision:'once'});if(await Bun.file(resolve(host.directory,'recovery.txt')).exists())break;await Bun.sleep(50);}
 expect(await Bun.file(resolve(host.directory,'recovery.txt')).text()).toBe('approved new attempt');expect(unwrap(await host.request('GET','/api/session/'+p.sessionId+'/context')).filter((m:any)=>m.type==='user')).toHaveLength(1);
 console.info('explicit fresh attempt',JSON.stringify({newSession:true,newInput:true,newPermission:true,providerTotal:provider.requests}));
 console.info('permission recovery evidence',JSON.stringify({providerBeforeRestart:count,providerAfterSameInputRetry:count,originalUsers:1,lostPermissionReply:404,changedPolicy:'deny no effect'}));
 }finally{await host.close();provider.close();}
},30000);
