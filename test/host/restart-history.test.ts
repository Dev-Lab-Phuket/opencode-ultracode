import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('interrupted native history survives crash and accepts a continuation prompt',async()=>{
 const provider=mockProvider();let host=await PrivateHost.start({plugin:resolve(import.meta.dir,'fixture-plugin.ts'),baseURL:provider.url});
 try{
  const session=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory}}));
  provider.setMode('hold');await host.request('POST','/api/session/'+session.id+'/prompt',{id:'msg_restart_original',text:'Read the fixture and return JSON.'});
  for(let i=0;i<100&&provider.requests===0;i++)await Bun.sleep(50);expect(provider.requests).toBeGreaterThan(0);
  const before=unwrap(await host.request('GET','/api/session/'+session.id+'/context'));
  const root=host.root;await host.crash();provider.setMode('success');host=await PrivateHost.start({root,plugin:resolve(import.meta.dir,'fixture-plugin.ts'),baseURL:provider.url});
  const after=unwrap(await host.request('GET','/api/session/'+session.id+'/context'));
  expect(after.filter((m:any)=>m.type==='user')).toEqual(before.filter((m:any)=>m.type==='user'));
  await host.request('POST','/api/session/'+session.id+'/prompt',{id:'msg_restart_continue',text:'Interrupted by restart. Continue and return JSON.'});
  let state:any;for(let i=0;i<200;i++){state=unwrap(await host.request('GET','/api/session/'+session.id));if(state.outcome)break;await Bun.sleep(50);}expect(state.outcome).toBe('succeeded');
  const history=unwrap(await host.request('GET','/api/session/'+session.id+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(2);
 }finally{await host.close();provider.close();}
},60000);
