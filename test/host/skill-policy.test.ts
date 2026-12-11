import {test,expect} from 'bun:test';
import {resolve} from 'node:path';import {randomUUID} from 'node:crypto';
import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('installed skill schema and tier allow lists enforce native skill loading',async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin:resolve(import.meta.dir,'skill-policy-fixture/index.ts'),baseURL:provider.url});
 try{
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},permissions:[{action:'*',resource:'*',effect:'allow'}],location:{directory:host.directory}}));
 const skills=['allowed*','!allowed-secret'];
 for(const [id,restricted,permitted] of [['allowed',true,true],['other',true,false],['allowed-secret',true,false],['other',false,true],['allowed-secret',false,true]] as const){
 provider.setTool('skill',{id});
 const p={runId:'skill-proof',ordinal:1,epoch:1,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID(),spec:{label:'skill',role:'writer',prompt:'Load the fixture skill'}};
 await host.request('POST','/api/rpc/skill.proof/start',{input:{origin:origin.id,p,...(restricted?{skills}:{})}});
 let history:any[]=[];for(let i=0;i<100;i++){history=unwrap(await host.request('GET','/api/session/'+p.sessionId+'/context'));if(history.some(m=>m.type==='idle'))break;await Bun.sleep(50);}
 expect(history.some(m=>m.type==='idle')).toBe(true);
 const serialized=JSON.stringify(history);if(permitted)expect(serialized).toContain('LOADED:'+id);else{expect(serialized).not.toContain('LOADED:'+id);expect(serialized).toContain('SKILL_PROHIBITED');expect(serialized).toContain('configured skills');}
 expect(unwrap(await host.request('GET','/api/session/'+p.sessionId+'/permission'))).toEqual([]);
 const schema=(provider.lastBody as any).tools.find((t:any)=>t.function.name==='skill').function.parameters;
 expect(schema.required).toEqual(['id']);expect(Object.keys(schema.properties)).toEqual(['id']);
 }
 const info=await host.request('POST','/api/rpc/skill.proof/info',{input:{}}) as any;
 expect(info.output.resources).toEqual([['allowed'],['other'],['allowed-secret']]);
 }finally{await host.close();provider.close();}
},30000);
