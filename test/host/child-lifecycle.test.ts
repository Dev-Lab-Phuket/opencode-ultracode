import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
test('general reader command executes; UUID child has readable title and remains accessible after interruption',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});
 const unwrap=(v:any)=>v?.data??v;
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},metadata:{workflow:{unitId:'origin-must-not-win'}},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  for(const interrupted of [false,true]){
   const prepared={runId:'lifecycle',ordinal:1,epoch:1,attemptId:crypto.randomUUID(),sessionId:'ses_'+crypto.randomUUID(),inputId:'msg_'+crypto.randomUUID(),spec:{label:'Readable investigation',role:'reader',prompt:'fixture'}};
   if(interrupted)provider.setMode('hold');else provider.setTool('execute',{code:'search({query:"shell"}); return await tools.shell({command:"touch forbidden.txt"})'});
   const result=(await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op:interrupted?'interrupt':'create',origin:origin.id,prepared}}) as any).output;
   expect(result.error).toBeUndefined();expect(result.value.ok).toBe(!interrupted);
   if(interrupted){expect(result.value.error.code).toBe('NATIVE_INTERRUPTED');expect(result.answer).toBe('confirmed');}
   const child=unwrap(await host.request('GET','/api/session/'+prepared.sessionId));
   expect(child.title).toBe('Readable investigation');expect(child.model).toEqual({providerID:'m0',id:'fixture',variant:'default'});expect(child.parentID).toBe(origin.id);
   expect(child.metadata.workflow.unitId).toBe(prepared.attemptId);
   expect(unwrap(await host.request('GET','/api/session/'+child.id+'/message')).length).toBeGreaterThan(0);
   const transcript=JSON.stringify(unwrap(await host.request('GET','/api/session/'+child.id+'/context')));if(!interrupted)expect(transcript).toContain('shell');
   expect(await Bun.file(resolve(host.directory,'forbidden.txt')).exists()).toBe(true);
  }
 }finally{await host.close();provider.close();}
},20000);
