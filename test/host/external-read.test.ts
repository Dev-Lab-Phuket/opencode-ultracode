import {test,expect} from 'bun:test';
import {resolve,join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
test('native external_directory denies outside reads',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});
 try{
  const path=join(host.root,'outside.txt');await writeFile(path,'EXTERNAL_SOURCE_SENTINEL');
  provider.setTool('read',{path});
  const session=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'external_directory',resource:'*',effect:'deny'}]}));
  await host.request('POST','/api/session/'+session.id+'/prompt',{id:'msg_external',text:'Read the source.'});
  let done=false;for(let i=0;i<200;i++){if(unwrap(await host.request('GET','/api/session/'+session.id)).outcome){done=true;break;}await Bun.sleep(20);}
  expect(done).toBe(true);const transcript=JSON.stringify(unwrap(await host.request('GET','/api/session/'+session.id+'/context')));expect(transcript).not.toContain('EXTERNAL_SOURCE_SENTINEL');expect(transcript).toMatch(/denied|rejected|permission/i);
 }finally{await host.close();provider.close();}
},15000);
