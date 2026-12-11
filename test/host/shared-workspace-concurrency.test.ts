import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('two default-tier agents are simultaneously in flight in one installed-host run',async()=>{
 const provider=mockProvider();provider.setMode('hold');const host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 try{const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
 const invoke=async(tool:string,request:any)=>{const response:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});expect(response.output.error,JSON.stringify(response)).toBeUndefined();return response.output.text;};
 await invoke('ultracode_run',{source:'return await parallel([()=>agent("first"),()=>agent("second")]);',title:'Concurrent default tiers'});
 let run:any;for(let i=0;i<500;i++){const snapshot:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});run=snapshot.output.runs[0];if(provider.requests>=2)break;await Bun.sleep(30);}
 expect(provider.requests).toBe(2);expect(['running','recovering']).toContain(run.state);expect(run.agents).toHaveLength(2);
 await invoke('ultracode_control',{action:'stop',id:run.id});
 }finally{await host.close();provider.close();}
},60000);
