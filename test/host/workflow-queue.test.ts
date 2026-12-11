import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';

const unwrap=(value:any)=>value?.data??value;
async function wait<T>(read:()=>Promise<T>,ready:(value:T)=>boolean):Promise<T>{
 let last:T|undefined;
 for(let i=0;i<300;i++){last=await read();if(ready(last))return last;await Bun.sleep(40);}
 throw Error('WORKFLOW_QUEUE_TIMEOUT: '+JSON.stringify(last));
}

test('installed host honors workflow capacity and exposes queued, stopped and admitted runs',async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'workflow-queue/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:Record<string,unknown>,tool='ultracode_control')=>{
   const reply:any=await host.request('POST','/api/rpc/ultracode.control.fixture/invoke',{input:{origin:origin.id,tool,request}});
   expect(reply.output.error,JSON.stringify(reply)).toBeUndefined();return reply.output.text;
  };
  const snapshot=async()=>((await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}})) as any).output.runs as any[];
  const byTitle=async(title:string)=>(await snapshot()).find(run=>run.title===title);
  provider.holdWhen(body=>JSON.stringify(body.messages??[]).includes('hold-capacity-agent'));
  await invoke({title:'Occupying capacity',source:'return await agent("hold-capacity-agent",{label:"Held",agentType:"reader"});'},'ultracode_run');
  await wait(()=>byTitle('Occupying capacity'),run=>run?.agents?.[0]?.state==='dispatching'&&provider.requests>0);
  await invoke({title:'Cancelled in queue',source:'return "must not run";'},'ultracode_run');
  const cancelled=await wait(()=>byTitle('Cancelled in queue'),run=>run?.displayState==='queued');
  expect(cancelled.agents).toHaveLength(0);
  const status=await invoke({action:'status',id:cancelled.id});
  expect(status).toContain('queued');
  expect(await invoke({action:'inspect',id:cancelled.id})).toContain('queued');
  await invoke({action:'stop',id:cancelled.id});
  await wait(()=>byTitle('Cancelled in queue'),run=>run?.state==='stopped');
  await invoke({title:'Waiting for capacity',source:'return await agent("admitted-agent",{label:"Admitted",agentType:"reader"});'},'ultracode_run');
  const queued=await wait(()=>byTitle('Waiting for capacity'),run=>run?.displayState==='queued');
  expect(queued.agents).toHaveLength(0);
  await invoke({action:'pause',id:queued.id});
  const paused=await wait(()=>byTitle('Waiting for capacity'),run=>run?.state==='paused');
  expect(paused.displayState).not.toBe('queued');
  await invoke({action:'resume',id:queued.id});
  await wait(()=>byTitle('Waiting for capacity'),run=>run?.displayState==='queued');
  expect(provider.requests).toBe(1);
  expect((await byTitle('Occupying capacity')).displayState).not.toBe('queued');
  const forms=unwrap(await host.request('GET','/api/session/'+origin.id+'/form'));
  expect(forms).toHaveLength(0);
  expect(unwrap(await host.request('GET','/api/session/'+origin.id+'/permission'))).toEqual([]);
  provider.release();provider.finishHeld();
  const completed=await wait(()=>byTitle('Waiting for capacity'),run=>['succeeded','failed'].includes(run?.state));
  expect(completed.state,JSON.stringify(completed)).toBe('succeeded');
  expect(completed.displayState).not.toBe('queued');
  expect(completed.agents).toHaveLength(1);
  expect((await byTitle('Cancelled in queue')).state).toBe('stopped');
 }finally{provider.release();provider.finishHeld();await host.close();provider.close();}
},60000);
