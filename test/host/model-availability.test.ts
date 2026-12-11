import {test,expect} from 'bun:test';
import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('installed host distinguishes pre-create unavailability and waits for delayed registration',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});
 try{
 const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory}}));
 for(const delayed of [false,true]){
 const prepared={runId:'availability',ordinal:1,attemptId:crypto.randomUUID(),sessionId:'ses_'+crypto.randomUUID(),inputId:'msg_'+crypto.randomUUID(),epoch:1,spec:{label:'availability',role:'reader',prompt:'x'}};
 const response=await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op:'model-availability',origin:origin.id,prepared,delayMs:delayed?80:1000,timeoutMs:delayed?1000:30}}) as any;const result=response.output;
 expect(result,JSON.stringify(response)).toBeDefined();expect(result.creates,JSON.stringify(response)).toBe(delayed?1:0);expect(result.notCreated).toBe(!delayed);expect(result.error).toContain(delayed?'CREATE_REQUEST_ISSUED':'MODEL_UNAVAILABLE');
 }
 expect(provider.requests).toBe(0);
 }finally{await host.close();provider.close();}
},60000);
