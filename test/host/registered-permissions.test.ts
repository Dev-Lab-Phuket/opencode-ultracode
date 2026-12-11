import {test,expect} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
for(const mode of ['allow','deny','ask','implicit-ask','mutation','inherit-ask','inherit-deny'])test('registered reader origin permission '+mode,async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'production/index.ts'),baseURL:provider.url});
 try{
  const tool=mode==='mutation'?'fixture_patch':'fixture_permission';provider.setTool('execute',{code:'search({query: "'+tool+'"}); return await tools["'+tool+'"]({})'});
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'m0',id:'fixture'},location:{directory:host.directory},permissions:[]}));
  const rules=mode==='implicit-ask'?[]:[{action:'*',resource:'*',effect:'allow'},...(['deny','ask','inherit-ask','inherit-deny'].includes(mode)?[{action:tool,resource:'*',effect:mode.replace('inherit-','')}]:[]),{action:'shell',resource:'*',effect:'deny'}];
  const prepared={runId:'registered',ordinal:1,attemptId:crypto.randomUUID(),sessionId:'ses_'+crypto.randomUUID(),inputId:'msg_'+crypto.randomUUID(),epoch:1,spec:{label:'registered',role:'reader',prompt:'fixture'}};
  const result=(await host.request('POST','/api/rpc/ultracode.m3/call',{input:{op:'registered-start',origin:origin.id,prepared,rules,inherit:mode.startsWith('inherit-')}}) as any).output;expect(result.error).toBeUndefined();
  let asks=0,terminal=false;
  for(let i=0;i<200;i++){const pending=unwrap(await host.request('GET','/api/session/'+prepared.sessionId+'/permission'));asks+=pending.length;for(const ask of pending)await host.request('POST','/api/session/'+prepared.sessionId+'/permission/'+ask.id+'/reply',{decision:'once'});const session=unwrap(await host.request('GET','/api/session/'+prepared.sessionId));if(session.outcome){terminal=true;break;}await Bun.sleep(20);}
  expect(terminal).toBe(true);expect(asks>0).toBe(mode==='inherit-ask');
  const transcript=JSON.stringify(unwrap(await host.request('GET','/api/session/'+prepared.sessionId+'/message')));
  expect(transcript.includes('PLUGIN_EFFECT:'+tool)).toBe(mode!=='inherit-deny');
 }finally{await host.close();provider.close();}
},15000);
