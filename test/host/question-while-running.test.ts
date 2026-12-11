import {test,expect} from 'bun:test';import {resolve} from 'node:path';import {PrivateHost} from '../../src/host/private-host';import {mockProvider} from './mock-provider';
const unwrap=(v:any)=>v?.data??v;
// Server-side rendering prerequisites, not a TUI rendering test: compare the native
// event, form and running tool state with and without an unrelated active workflow.
test('native question events, forms and tool state survive an unrelated active workflow',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'control/index.ts'),baseURL:provider.url});
 let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;let stream:Promise<void>|undefined;
 type NativeEvent={type:string;location?:{directory:string};data:{form?:{id:string};id?:string}};
 const events:NativeEvent[]=[];
 const wait=async<T>(read:()=>Promise<T>,ready:(value:T)=>boolean):Promise<T>=>{for(let i=0;i<200;i++){const value=await read();if(ready(value))return value;await Bun.sleep(30);}throw Error('QUESTION_FIXTURE_TIMEOUT');};
 // IDs differ between sessions; keep every other metadata/state field for comparison.
 const stable=(value:unknown):unknown=>JSON.parse(JSON.stringify(value,(_key,v)=>typeof v==='string'&&/^(frm_|ses_|msg_|evt_)/.test(v)?'<native-id>':v));
 try{
  const response=await host.response('GET','/api/event');expect(response.ok).toBe(true);
  reader=response.body!.getReader();
  stream=(async()=>{const decoder=new TextDecoder();let buffer='';while(true){const {done,value}=await reader!.read();if(done)return;buffer+=decoder.decode(value,{stream:true}).replaceAll('\r\n','\n');while(true){const boundary=buffer.indexOf('\n\n');if(boundary<0)break;const frame=buffer.slice(0,boundary);buffer=buffer.slice(boundary+2);const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');if(data)events.push(JSON.parse(data));}}})();
  await wait(async()=>events,all=>all.some(event=>event.type==='server.connected'));
  const session=async()=>unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  provider.setResponder(body=>JSON.stringify(body.messages??[]).includes('ask me')?{tool:{name:'question',input:{questions:[{question:'Still rendered?',header:'Test',options:[{label:'yes',description:'fixture'}]}]}}}:{});
  const question=async()=>{
   const other=await session();
   expect(other.location.directory).toBe(host.directory);
   await host.request('POST','/api/session/'+other.id+'/prompt',{text:'ask me'});
   const forms=await wait<any[]>(async()=>unwrap(await host.request('GET','/api/session/'+other.id+'/form')),forms=>forms.length>0);
   expect(forms).toHaveLength(1);expect(forms[0].sessionID).toBe(other.id);
   const event=await wait(async()=>events.find(event=>event.type==='form.created'&&event.data.form?.id===forms[0].id),event=>event!==undefined);
   if(!event)throw Error('QUESTION_FORM_EVENT_MISSING');
   expect(event.location?.directory).toBe(host.directory);expect(event.data.form).toEqual(forms[0]);
   const tools=await wait<any[]>(async()=>{const history=unwrap(await host.request('GET','/api/session/'+other.id+'/context'));return history.filter((message:any)=>message.type==='assistant').flatMap((message:any)=>message.content??[]).filter((part:any)=>part.type==='tool'&&part.name==='question');},tools=>tools.some(tool=>tool.state.status==='running'));
   expect(tools).toHaveLength(1);
   const snapshot=stable({form:{title:forms[0].title,fields:forms[0].fields,metadata:forms[0].metadata},event:{type:event.type,location:event.location},tool:{name:tools[0].name,state:tools[0].state,native:tools[0].native}});
   await host.request('POST','/api/session/'+other.id+'/interrupt');
   await wait<any[]>(async()=>unwrap(await host.request('GET','/api/session/'+other.id+'/form')),forms=>forms.length===0);
   await wait(async()=>events.find(event=>event.type==='form.cancelled'&&event.data.id===forms[0].id),Boolean);
   return snapshot;
  };
  const baseline=await question();
  const origin=await session();
  provider.holdWhen(body=>JSON.stringify(body.messages??[]).includes('hold-workflow-agent'));
  await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool:'ultracode_run',request:{title:'Busy',source:'return await agent("hold-workflow-agent",{label:"busy",agentType:"reader"});'}}});
  const snapshot=async()=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs[0];
  const run=await wait(snapshot,run=>run?.agents?.[0]?.state==='dispatching');
  expect(run.agents[0].state).toBe('dispatching');
  expect(await question()).toEqual(baseline);
  // The unrelated question did not complete or interrupt the held workflow.
  expect((await snapshot()).agents[0].state).toBe('dispatching');
 }finally{await reader?.cancel();await stream?.catch(()=>{});provider.release();provider.finishHeld();await host.close();provider.close();}
},60000);
