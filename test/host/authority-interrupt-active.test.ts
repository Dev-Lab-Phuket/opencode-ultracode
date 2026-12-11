import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {randomUUID} from 'node:crypto';
import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
test('active native write edit read and shell settle with validated output and usage without content fingerprint polling',async()=>{
 const provider=mockProvider();const host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});const unwrap=(v:any)=>v?.data??v;
 try{const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]})).id;
 for(const [name,input] of [['write',{path:'active.txt',content:'before'}],['edit',{path:'active.txt',oldString:'before',newString:'after'}],['read',{path:'active.txt'}],['execute',{code:'search({query:"shell"}); return await tools.shell({command:"touch active-shell.txt"})'}]] as const){provider.setTool(name,input);const prepared={runId:'active',ordinal:1,epoch:1,attemptId:randomUUID(),sessionId:'ses_'+randomUUID(),inputId:'msg_'+randomUUID(),spec:{label:name,role:'writer',prompt:'fixture',outputSchema:{type:'object',required:['ok','fixture'],properties:{ok:{type:'boolean'},fixture:{type:'string'}},additionalProperties:false}}};const result=(await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op:'create',origin,prepared}}) as any).output;
 expect(result.error).toBeUndefined();expect(result.value).toEqual({ok:true,output:{ok:true,fixture:'m0'},usage:result.usage});expect(result.usage.inputTokens).toBeGreaterThan(0);expect(result.usage.outputTokens).toBeGreaterThan(0);expect(result.activity.length).toBeGreaterThan(0);
 }
 expect(await Bun.file(resolve(host.directory,'active.txt')).text()).toBe('after');expect(await Bun.file(resolve(host.directory,'active-shell.txt')).exists()).toBe(true);
 }finally{await host.close();provider.close();}
},30000);
