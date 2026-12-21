import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isRunSession,isUnit} from './sessions';

const unwrap=(value:any)=>value?.data??value;
async function until<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,label:string){
 for(const deadline=Date.now()+10_000;;){const value=await read();if(ready(value))return value;if(Date.now()>=deadline)throw Error(label+': '+JSON.stringify(value));await Bun.sleep(30);}
}

for(const pause of [false,true])test('a witnessed native compaction keeps the writer tools and exact result'+(pause?' across a provider-wait pause':' on one attempt'),async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 let summaryRequested=false,releaseSummary!:()=>void;
 const holdSummary=new Promise<void>(resolve=>{releaseSummary=resolve;});
 const expected={answer:47,label:'compacted'};
 let pausedAttempt:string|undefined;
 provider.setResponse(JSON.stringify(expected));
 provider.setSummary(()=>{summaryRequested=true;return holdSummary.then(()=>'## Objective\n- Complete the writer fixture.');});
 provider.setResponder(()=>provider.requests===1?{tool:{name:'write',input:{path:'before-cut.txt',content:'before'}}}:{});
 try{
  const h=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});host=h;
  const origin=unwrap(await h.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:h.directory},permissions:[{action:'*',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'ask'}]}));
  const invoke=async(request:unknown,tool='ultracode_control')=>{
   const response:any=await h.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});
   expect(response.output.error,JSON.stringify(response)).toBeUndefined();return response.output.text;
  };
  const snapshot=async()=>((await h.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs[0];
  await invoke({source:'return await agent("Write the fixture",{label:"writer",agentType:"writer",schema:{type:"object",required:["answer","label"],properties:{answer:{type:"number"},label:{type:"string"}}}});'},'ultracode_run');
  const id=(await snapshot()).id;
  const units=async()=>(unwrap(await h.request('GET','/api/session')) as {id:string}[]).filter(isUnit);
  const [{id:child}]=await until(units,value=>value.length===1,'child creation');
  const path='/api/session/'+child;
  const asks=async()=>unwrap(await h.request('GET',path+'/permission')) as {id:string}[];
  const [first]=await until(asks,value=>value.length===1,'first write permission');
  const reply=(id:string)=>h.request('POST',path+'/permission/'+id+'/reply',{decision:'once'});
  await h.request('POST',path+'/compact',{delivery:'steer'});
  await reply(first!.id);
  const context=async()=>unwrap(await h.request('GET',path+'/context')) as {id:string;type:string;status?:string}[];
  const running=await until(context,value=>summaryRequested&&value.some(m=>m.type==='compaction'&&m.status==='running'),'running compaction');
  const marker=running.find(m=>m.type==='compaction')!;expect(running.some(m=>m.type==='user')).toBe(true);
  // Hold the real summary long enough for the adapter's existing (up to 1 s) observation loop to see the marker.
  await Bun.sleep(1500);
  provider.retryTool('write',{path:'after-cut.txt',content:'after'});releaseSummary();
  const cut=await until(context,value=>value[0]?.type==='compaction'&&value[0].status==='completed','completed compaction');
  expect(cut[0]!.id).toBe(marker.id);expect(cut.some(m=>m.type==='user')).toBe(false);
  const [second]=await until(asks,value=>value.length===1&&value[0]!.id!==first!.id,'post-compaction write permission');
  if(pause)provider.setLimit(1,429,{error:{type:'usage_limit_reached',message:'You have reached your usage limit',resets_at:Date.now()+5000}});
  provider.setResponse(JSON.stringify(expected));await reply(second!.id);
  const inspect=async()=>JSON.parse(await invoke({action:'inspect',id}));
  if(pause){
   const waiting=await until(inspect,value=>!!value.agents[0]?.limitWait,'compacted provider wait');pausedAttempt=waiting.attempts[0].id;
   await invoke({action:'pause',id});
   await until(inspect,value=>value.run.state==='paused'&&!value.run.active,'paused adapter disposal');
   await invoke({action:'resume',id});
  }
  const run=await until(snapshot,value=>['succeeded','failed'].includes(value?.state)&&value.result!==undefined,'workflow settlement');
  expect(run.state,JSON.stringify(run)).toBe('succeeded');expect(run.result).toEqual(expected);expect(run.agents[0].attempts[0].toolsTotal).toBe(2);
  expect(await Bun.file(resolve(h.directory,'after-cut.txt')).text()).toBe('after');
  expect((await units()).map(s=>s.id)).toEqual([child]);
  const inspection=await until(inspect,value=>!value.run.active,'final inspection');expect(inspection.attempts).toHaveLength(1);
  if(pause){expect(inspection.attempts[0].id).toBe(pausedAttempt);expect(inspection.limitWaitCount).toBe(1);}
  expect(inspection.events.some((event:{type:string})=>event.type==='AttemptUncertain')).toBe(false);
  const sidebar=await h.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id,view:'sidebar'}}) as any;
  expect(sidebar.output.runs[0].inspectionWarning).toBeUndefined();
  expect(sidebar.output.runs[0].agents[0].attempts[0].toolsTotal).toBe(2);
 }finally{releaseSummary();try{await host?.close();}finally{provider.close();}}
},45000);

test('after host restart an already compacted relay resumes the same workflow parent',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'control/index.ts');let host:PrivateHost|undefined;
 provider.setSummary(async()=> '## Objective\n- Summarize the fixture relay.');
 try{
  const initial=await PrivateHost.start({plugin,baseURL:provider.url});host=initial;
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:unknown,tool='ultracode_control')=>{
   const {output}=await host!.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}}) as any;
   expect(output.error,JSON.stringify(output)).toBeUndefined();return output.text;
  };
  const sessions=async()=>unwrap(await host!.request('GET','/api/session')) as {id:string;parentID:string}[];
  const snapshot=async()=>(await host!.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output.runs[0];
  provider.setLimit(1,429,{error:{type:'usage_limit_reached',message:'You have reached your usage limit',resets_at:Date.now()+5000}});
  await invoke({source:'return await agent("Return the fixture");'},'ultracode_run');
  const {id}=await until<{id:string}>(snapshot,Boolean,'workflow launch');
  const inspect=async()=>JSON.parse(await invoke({action:'inspect',id}));
  const waiting=await until(inspect,value=>!!value.agents[0]?.limitWait,'provider wait');
  const relay=(await sessions()).find(isRunSession)!;expect(relay.parentID).toBe(origin.id);
  await invoke({action:'pause',id});await until(inspect,value=>value.run.state==='paused'&&!value.run.active,'paused');
  await initial.shutdown();host=await PrivateHost.start({root:initial.root,plugin,baseURL:provider.url});
  const path='/api/session/'+relay.id;
  await host.request('POST',path+'/model',{model:{providerID:'control-fixture',id:'fixture'}});
  await host.request('POST',path+'/compact',{delivery:'steer'});
  await until(async()=>unwrap(await host!.request('GET',path+'/context')),value=>value[0]?.type==='compaction'&&value[0].status==='completed','completed relay cut');
  await host.request('POST',path+'/model',{model:{providerID:'ultracode-relay',id:'relay'}});
  await invoke({action:'resume',id});
  const result=await until(inspect,value=>['succeeded','failed'].includes(value.run.state)&&!value.run.active,'resumed workflow settlement');
  expect(result.run.state,JSON.stringify(result.events)).toBe('succeeded');expect(result.attempts.map((a:{id:string})=>a.id)).toEqual([waiting.attempts[0].id]);
  expect(result.events.some((event:{type:string})=>event.type==='ServiceBlocked')).toBe(false);
  const all=await sessions();expect(all.filter(isRunSession).map(s=>s.id)).toEqual([relay.id]);expect(all.filter(isUnit).map(s=>s.parentID)).toEqual([relay.id]);
 }finally{try{await host?.close();}finally{provider.close();}}
},45000);
