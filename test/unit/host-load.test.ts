import {expect,test} from 'bun:test';
import {listedModel,modelLookup} from '../../src/host/models';
import {relayReady,RELAY_PROVIDER,RELAY_MODEL} from '../../src/host/relay';
import {OpenCodeAdapter} from '../../src/host/adapter';
import {setAdapterTimingForTest} from '../../src/host/test-timing';

// A transform probe makes the host rebuild its catalog and broadcast model.updated to every open tab.
function host(models:{providerID:string;id:string;variants?:{id:string}[]}[]|null,editor:Record<string,{variants:{id:string}[]}>={}){
 const counts={list:0,transforms:0};
 const model={
  ...(models===null?{}:{list:async()=>{counts.list++;return {location:{directory:'/x'},data:models};}}),
  transform:async(callback:(editor:unknown)=>void)=>{counts.transforms++;callback({get:(provider:string,id:string)=>editor[provider+'/'+id]});return {dispose:async()=>{}};},
 };
 return {ctx:{model} as never,counts};
}
test('model lookup reads the host list and never probes the catalog when the model is listed',async()=>{
 const {ctx,counts}=host([{providerID:'p',id:'m',variants:[{id:'high'}]}]);
 expect(await listedModel(ctx,'p','m')).toEqual({variants:['high']});
 const lookup=modelLookup(ctx,'p','m');for(let i=0;i<20;i++)expect(await lookup(i===19)).toEqual({variants:['high']});
 expect(counts.transforms).toBe(0);
});
test('a model missing from the list is probed once on the first miss and once at the deadline, not every poll',async()=>{
 const {ctx,counts}=host([],{});
 const lookup=modelLookup(ctx,'p','m');for(let i=0;i<50;i++)expect(await lookup(false)).toBeUndefined();
 expect(counts.transforms).toBe(1);expect(await lookup(true)).toBeUndefined();expect(counts.transforms).toBe(2);
 // Only the catalog editor sees it (for example disabled in the list): still found, without a probe per poll.
 const hidden=host([],{'p/m':{variants:[{id:'low'}]}});expect(await modelLookup(hidden.ctx,'p','m')(false)).toEqual({variants:['low']});expect(hidden.counts.transforms).toBe(1);
});
test('hosts without a model list keep the catalog probe',async()=>{
 const {ctx,counts}=host(null,{'p/m':{variants:[]}});
 expect(await modelLookup(ctx,'p','m')(false)).toEqual({variants:[]});expect(counts.transforms).toBe(1);
});
test('relay readiness waits on the list without a catalog probe per poll',async()=>{
 let ready=false;const counts={transforms:0};
 const ctx={model:{list:async()=>({data:ready?[{providerID:RELAY_PROVIDER,id:RELAY_MODEL,variants:[]}]:[]}),transform:async()=>{counts.transforms++;return {dispose:async()=>{}};}}} as never;
 setTimeout(()=>{ready=true;},450);
 expect(await relayReady(ctx,5000)).toBe(true);expect(counts.transforms).toBe(1);
});

function runningTool(options:{fullCheck:()=>Promise<void>;local:()=>void}){
 const adapter=Object.create(OpenCodeAdapter.prototype) as any;let wrapped:any;let interrupts=0;
 adapter.registrations=[];adapter.interruptionReasons=new Map();
 adapter.ctx={tool:{transform:async(fn:any)=>{fn({list:()=>[{id:'shell'}],update:(_id:string,update:(tool:any)=>void)=>{const tool={execute:async(_input:unknown,context:any)=>context.body()};update(tool);wrapped=tool.execute;}});return {dispose:async()=>{}};},hook:async()=>({dispose:async()=>{}})},session:{hook:async()=>({dispose:async()=>{}}),interrupt:async()=>{interrupts++;}},permission:{hook:async()=>({dispose:async()=>{}})}};
 adapter.executableAuthority=async()=>{await options.fullCheck();return {prepared:{spec:{}}};};
 adapter.localAuthority=()=>options.local();
 return {adapter,run:async(body:()=>Promise<unknown>)=>{await adapter.hooks();return wrapped({},{sessionID:'child',messageID:'msg',body});},interrupts:()=>interrupts};
}
test('a running tool re-reads native authority at most every toolFullCheckMs and checks local authority in between',async()=>{
 const restore=setAdapterTimingForTest({toolCheckMs:10,toolFullCheckMs:200});let full=0,local=0;
 try{
  const tool=runningTool({fullCheck:async()=>{full++;},local:()=>{local++;}});
  await tool.run(()=>Bun.sleep(500));
  // One check at tool start, then about one native re-read per 200 ms; the 10 ms loop runs local checks only.
  expect(full).toBeGreaterThanOrEqual(2);expect(full).toBeLessThanOrEqual(4);expect(local).toBeGreaterThan(10);expect(tool.interrupts()).toBe(0);
 }finally{restore();}
});
test('losing local authority while a tool runs interrupts the session within one short check',async()=>{
 const restore=setAdapterTimingForTest({toolCheckMs:10,toolFullCheckMs:60000});let revoked=false;
 try{
  const tool=runningTool({fullCheck:async()=>{},local:()=>{if(revoked)throw Error('ATTEMPT_NOT_EXECUTABLE');}});
  const started=Date.now();setTimeout(()=>{revoked=true;},50);
  await tool.run(async()=>{while(!tool.interrupts()&&Date.now()-started<2000)await Bun.sleep(5);});
  expect(tool.interrupts()).toBe(1);expect(Date.now()-started).toBeLessThan(500);
  expect(tool.adapter.interruptionReasons.get('child')).toContain('ATTEMPT_NOT_EXECUTABLE');
 }finally{restore();}
});

test('an unchanged native attempt backs off its settlement poll to maxPollMs and resets on a change',async()=>{
 const original=Bun.sleep;const sleeps:number[]=[];let polls=0;
 try{
  Bun.sleep=(async(ms:number)=>{sleeps.push(ms);}) as typeof Bun.sleep;
  const adapter=Object.create(OpenCodeAdapter.prototype) as any;adapter.interruptionReasons=new Map();
  // Ten unchanged polls, then a pending permission (a change), then five more unchanged, then the outcome.
  adapter.inspect=async()=>{polls++;if(polls>16)return {value:{ok:true,output:'done',usage:null}};return {session:{},permissions:polls>10?[{id:'per'}]:[],value:undefined};};
  expect(await adapter.attempt({prepared:{sessionId:'child'}}).result).toEqual({ok:true,output:'done',usage:null});
  expect(sleeps.slice(0,10)).toEqual([50,100,200,400,800,1000,1000,1000,1000,1000]);
  expect(sleeps.slice(10)).toEqual([50,100,200,400,800,1000]);
 }finally{Bun.sleep=original;}
});
