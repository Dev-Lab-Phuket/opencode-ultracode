import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
test('API-created session without agent or model runs writer/reader workflow',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'model-fallback/index.ts'),baseURL:provider.url});
 try{
 const origin:any=(await host.request('POST','/api/session',{location:{directory:host.directory}}) as any).data;expect(origin.model??null).toBeNull();expect(origin.agent??null).toBeNull();
 const invoke=async(tool:string,request:any)=>{const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});expect(response.output.error,JSON.stringify(response)).toBeUndefined();return response.output.text;};
 await invoke('ultracode_run',{source:'await agent("write fixture",{agentType:"writer",label:"build"});return await agent("read fixture",{agentType:"reader",label:"audit"});'});
 let run:any;for(let i=0;i<200;i++){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});run=view.output.runs[0];if(run&&['succeeded','failed','needs_attention'].includes(run.state))break;await Bun.sleep(50);}expect(run?.state,JSON.stringify(run)).toBe('succeeded');expect(provider.requests).toBeGreaterThan(0);expect((await host.request('GET','/api/session/'+origin.id+'/permission') as any).data??[]).toEqual([]);
 }finally{await host.close();provider.close();}
},30000);
