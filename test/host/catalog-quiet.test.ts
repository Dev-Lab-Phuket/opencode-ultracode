import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
// Model lookups must read the host's model list. A catalog transform probe makes the host rebuild its catalog and
// broadcast model.updated, and every open tab then refetches its model list: per agent that flooded busy projects.
test('running workflow agents never rebuild the host model catalog',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 const events:{type:string}[]=[];const abort=new AbortController();
 const wait=async<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,label:string):Promise<T>=>{for(let i=0;i<400;i++){const value=await read();if(ready(value))return value;await Bun.sleep(50);}throw Error('timed out waiting for '+label);};
 // A raw long-lived event stream: PrivateHost requests carry a 15 s timeout.
 const stream=(async()=>{
  const response=await host.stream('/api/event',abort.signal);
  const reader=response.body!.getReader(),decoder=new TextDecoder();let buffer='';
  while(true){const {done,value}=await reader.read();if(done)return;buffer+=decoder.decode(value,{stream:true}).replaceAll('\r\n','\n');for(let boundary=buffer.indexOf('\n\n');boundary>=0;boundary=buffer.indexOf('\n\n')){const data=buffer.slice(0,boundary).split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');buffer=buffer.slice(boundary+2);if(data)events.push(JSON.parse(data));}}
 })().catch(()=>{});
 try{
  await wait(async()=>events,all=>all.some(event=>event.type==='server.connected'),'event stream');
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  // The host's own startup catalog broadcast settles before the workflow starts; it is not caused by agents.
  // It ends with plugin.updated; then wait until 1.5 s pass without a model.updated event.
  // The location loads its plugins lazily: one plugin RPC boots it before counting.
  await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});await host.request('GET','/api/model');
  await wait(async()=>events,all=>all.some(event=>event.type==='plugin.updated'),'startup catalog');
  for(let seen=-1,quietSince=Date.now();Date.now()-quietSince<1500;await Bun.sleep(50)){const count=events.filter(event=>event.type==='model.updated').length;if(count!==seen){seen=count;quietSince=Date.now();}}
  const before=events.filter(event=>event.type==='model.updated').length;
  const launched:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Catalog quiet',source:'return await parallel(["a","b","c"].map(label=>()=>agent("Return JSON",{label,agentType:"reader"})));'}}});
  expect(launched.output.text,JSON.stringify(launched)).toContain('Started workflow');
  await wait(async()=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs[0]?.state,state=>state==='succeeded','workflow success');
  expect(events.filter(event=>event.type==='model.updated').length-before,'model.updated events while three agents ran').toBe(0);
 }finally{abort.abort();await stream;await host.close();provider.close();}
},60000);
