import {spawn,execFile} from 'node:child_process';
import {canonical,object,exact,type JSONValue} from '../contracts/json';
import {Decoder,FRAME_BYTES,effectiveLimits,spec,outcome,type AgentSpec,type Outcome,type Limits} from '../contracts/v1';
import {assertSchema,validateSchema} from '../contracts/schema';
import {GUEST_V1} from './guest-v1';
export interface RuntimePhase {id:string;name:string;parent?:string;kind?:'workflow';callIndex?:number;state?:string}
import {BINARY,nativeIdentity} from './build-native';
import {inventoryDescriptors} from './descriptors';
import {validateSource} from '../contracts/source';
import {stripMeta,parseMeta} from '../library/meta';
import {CreationNotStarted} from './creation';
/** Independent worker RSS check interval. Each sample spawns `ps`; the worker's own heap/stack limits apply between samples. */
export const RSS_SAMPLE_MS=200;
export interface Attempt {result:Promise<Outcome>;interrupt():Promise<'confirmed'|'unknown'>}
export interface Adapter {create(spec:AgentSpec,agentId:string,signal:AbortSignal):Promise<Attempt>}
// Trusted adapter signal: creation was never entered; safe to retain queued intent.
export class AdmissionDeferred extends Error {readonly dispatched=false;constructor(){super('ADMISSION_DEFERRED');}}
export interface RunOptions {runId:string;args?:JSONValue;budget?:number;scriptDirectories?:string[];workflows?:{name:string;source:string}[];argsSchema?:unknown;limits?:Partial<Limits>;validateOnly?:boolean;cleanupMs?:number;deadlineMs?:number;startupMs?:number;policy?:(spec:AgentSpec)=>void;inspectDescriptors?:boolean;journal?:JournalHooks}
export interface JournalHooks {workflowAdmission?(state:'queued'|'running'):void;beforeRelease?(id:number,value:unknown):void;beforeCall?(id:number,spec:AgentSpec):void;rejectedCall?(id:number,spec:unknown,message:string):void;activity?(type:'log'|'phase',value:unknown):void;assertAdmission?():void;releaseOrder?:number[];signal?:AbortSignal;paused?():boolean;quiescent?():void;cpuGrant?(replyId:number|null):number;cpuSettled?(spentMs:number):void}
export interface RunResult {state:'succeeded'|'failed';value?:JSONValue;error?:string;owned:{agentId:string;state:string}[];trace:{type:string;id?:number;value?:unknown}[];logs:string[];phases:RuntimePhase[];identity:Record<string,unknown>;peakRss:number;stderr:string;descriptors?:unknown}
interface Owned {id:number;agentId:string;spec:AgentSpec;state:'queued'|'creating'|'active'|'terminal'|'unknown';controller:AbortController;attempt?:Attempt;creation?:Promise<void>;cancellation?:Promise<void>}
import {workflowSlot} from './workflow-queue';
/** Catalog page requests use ids above this, apart from agent call ordinals; the native worker keeps the same base. */
export const CATALOG_PAGE_BASE=1073741823;
/** Room left in a 1 MiB reply frame for the envelope, id, grant and the page's JSON punctuation. */
const PAGE_BYTES=FRAME_BYTES-16384;
/** Upper bound for measuring one entry: 6 bytes per escaped character of a 256 KiB source, with room for phases. */
const MEASURE_BYTES=8*1024*1024;
/**
 * The saved-workflow catalog split into pages that each fit one reply frame, keyed by starting offset. The guest
 * loads every page before the script body runs, so a catalog of any total size starts and behaves as if inline.
 */
export function catalogPages(list:readonly {name:string;source:string}[],phases:(source:string)=>string[]){
 type Entry={name:string;source:string;phases:string[];tooLarge?:true};
 const pages=new Map<number,Entry[]>();let page:Entry[]=[],bytes=0,start=0;
 list.forEach((w,index)=>{
  validateSource(w.source);let entry:{name:string;source:string;phases:string[];tooLarge?:true}={name:w.name,source:stripMeta(w.source),phases:phases(w.source)};
  // The page travels as JSON text inside the reply frame, so each entry is counted with that second escaping.
  // Measurement-only bound: a 256 KiB source of control characters escapes to about 1.5 MiB, which must reach the
  // tooLarge fallback below instead of failing every run at the default 1 MiB canonical limit.
  const measure=()=>Buffer.byteLength(JSON.stringify(canonical(entry,MEASURE_BYTES)))+1;let size=measure();
  // Only escape-heavy sources near the 256 KiB file limit get here. One such file must not stop every run of the
  // project, so it fails only when a script calls it.
  if(size>PAGE_BYTES){entry={name:w.name,source:'',phases:[],tooLarge:true};size=measure();}
  if(page.length&&bytes+size>PAGE_BYTES){pages.set(start,page);page=[];bytes=0;start=index;}
  page.push(entry);bytes+=size;
 });
 if(page.length)pages.set(start,page);
 return {pages,size:list.length};
}
export async function run(source:string,adapter:Adapter,options:RunOptions):Promise<RunResult>{
 validateSource(source);const body=stripMeta(source);const metadataPhases=(s:string)=>(stripMeta(s)!==s?parseMeta(s).meta.phases??[]:[]).map(p=>typeof p==='string'?p:p.title);const declaredPhases=metadataPhases(source);source=body;if(options.budget!==undefined&&(!Number.isSafeInteger(options.budget)||options.budget<1))throw Error('BUDGET_OPTION');const catalog=catalogPages(options.workflows??[],metadataPhases);
 if(options.startupMs!==undefined&&(!Number.isSafeInteger(options.startupMs)||options.startupMs<1||options.startupMs>300_000))throw Error("STARTUP_TIMEOUT_RANGE");
 if(options.journal?.signal?.aborted)throw Error('CONTROLLER_INTERRUPTED');
 if(!/^[A-Za-z0-9_-]{1,64}$/.test(options.runId))throw Error('RUN_ID');
 const args=options.args??null;canonical(args);const limits=effectiveLimits(options.limits);
 if(options.argsSchema!==undefined){validateSchema(options.argsSchema);assertSchema(options.argsSchema,args);}
 const releaseWorkflow=await workflowSlot(options.journal?.signal,options.journal?.workflowAdmission);try{const selected={identity:await nativeIdentity(),binary:BINARY};if(options.journal?.signal?.aborted)throw Error('CONTROLLER_INTERRUPTED');const {identity}=selected;
 return await new Promise<RunResult>((resolve)=>{
  const result:RunResult={state:'failed',owned:[],trace:[],logs:[],phases:[],identity,peakRss:0,stderr:''};
  const child=spawn(selected.binary,[],{env:{LANG:'C',TZ:'UTC',ASAN_OPTIONS:'abort_on_error=1:symbolize=0',UBSAN_OPTIONS:'halt_on_error=1:print_stacktrace=0'},stdio:['pipe','pipe','pipe']});
  let workerExited=false;let confirmExit:()=>void=()=>{};const exited=new Promise<void>(done=>{confirmExit=done;});child.once('close',()=>{workerExited=true;confirmExit();});
  const decoder=new Decoder(),owned=new Map<number,Owned>(),replies:{id:number;reject:boolean;value:unknown}[]=[];
  const guestPending=new Set<number>(),scriptRequests=new Set<number>();let lastPage=CATALOG_PAGE_BASE;
  let closed=false,admission=true,cleaning=false,idle=false,lastId=0,active=0,terminal:Record<string,unknown>|undefined;
  let replayRelease=0;
  let ready=false,startSent=false;
  const retainedCallLimit=1000; // v1 logical-agent ceiling; history cannot grow without bound.
  let watchdog:ReturnType<typeof setTimeout>,deadline:ReturnType<typeof setTimeout>,sampler:ReturnType<typeof setInterval>;
  const timeout=<T>(promise:Promise<T>,ms:number,fallback:T):Promise<T>=>new Promise(resolve=>{const timer=setTimeout(()=>resolve(fallback),ms);promise.then(v=>{clearTimeout(timer);resolve(v);},()=>{clearTimeout(timer);resolve(fallback);});});
  function arm(){clearTimeout(watchdog);watchdog=setTimeout(()=>fail('WATCHDOG'),limits.watchdogMs);}
  function write(type:string,payload:Record<string,unknown>){
   if(closed)return;
   try{const text=canonical({v:1,runId:options.runId,type,payload});const b=Buffer.from(text),h=Buffer.alloc(4);h.writeUInt32BE(b.length);child.stdin.write(Buffer.concat([h,b]));}catch(e){fail(String(e));}
  }
  async function cancel(entry:Owned):Promise<void>{
   entry.controller.abort();
   if(entry.state==='queued'){entry.state='terminal';return;}
   if(entry.creation)await timeout(entry.creation,options.cleanupMs??500,undefined);
   if((entry as Owned).state==='queued'){entry.state='terminal';return;}
   if(entry.state==='terminal')return;
   if(!entry.attempt){entry.state='unknown';return;}
   entry.cancellation??=timeout(Promise.resolve().then(()=>entry.attempt!.interrupt()),options.cleanupMs??500,'unknown').then(answer=>{entry.state=answer==='confirmed'?'terminal':'unknown';});
   await entry.cancellation;
  }
  async function fail(error:string){
   if(cleaning)return;cleaning=true;admission=false;result.error=error;clearTimeout(watchdog);clearTimeout(deadline);
   child.kill('SIGKILL');
   if(options.journal?.signal?.reason!=='shutdown')await Promise.all([...owned.values()].map(cancel));
   await timeout(exited,1000,undefined);
   result.state='failed';
   finish();
  }
  function finish(){if(closed)return;closed=true;clearTimeout(watchdog);clearTimeout(deadline);clearInterval(sampler);child.kill('SIGKILL');result.owned=[...owned.values()].map(e=>({agentId:e.agentId,state:e.state}));releaseWorkflow();resolve(result);}
  function release(){
   if(options.journal?.paused?.()){if(active===0)options.journal.quiescent?.();return;}
   if(!admission||!idle||!replies.length)return;
   const expected=options.journal?.releaseOrder?.[replayRelease];const index=expected===undefined?0:replies.findIndex(r=>scriptRequests.has(r.id)||r.id===expected);if(index<0)return;
   const reply=replies.splice(index,1)[0];if(!reply)return;
   try{options.journal?.assertAdmission?.();if(!scriptRequests.has(reply.id))options.journal?.beforeRelease?.(reply.id,reply.value);}catch(e){void fail(String(e));return;}if(expected!==undefined&&!scriptRequests.has(reply.id))replayRelease++;
   guestPending.delete(reply.id);
   idle=false;result.trace.push({type:'release',id:reply.id,value:reply.value});arm();
   try{write('reply',{id:reply.id,text:canonical({reject:reply.reject,value:reply.value}),cpuGrant:options.journal?.cpuGrant?.(reply.id)??limits.cpuMs});}catch(e){void fail(String(e));}
  }
  function enqueue(id:number,value:unknown,reject=false){if(!admission)return;replies.push({id,value,reject});release();}
  function schedule(){
   if(!admission||options.journal?.paused?.())return;
   try{options.journal?.assertAdmission?.();}catch(e){void fail(String(e));return;}
   for(const entry of owned.values()){
    if(active>=limits.concurrency)break;if(entry.state!=='queued')continue;
    active++;entry.state='creating';
    // Ownership exists before create can synchronously throw or asynchronously race cancellation.
    entry.creation=Promise.resolve().then(()=>adapter.create(entry.spec,entry.agentId,entry.controller.signal)).then(attempt=>{
     entry.attempt=attempt;
     if(options.journal?.signal?.reason==='shutdown'){void attempt.result.catch(()=>{});return;}
     if(!admission){void attempt.result.catch(()=>{});entry.cancellation??=timeout(Promise.resolve().then(()=>attempt.interrupt()),options.cleanupMs??500,'unknown').then(answer=>{entry.state=answer==='confirmed'?'terminal':'unknown';});return;}
     entry.state='active';
     const operation=entry.spec.timeoutMs?timeout<Outcome>(attempt.result,entry.spec.timeoutMs,{ok:false,error:{code:'AGENT_TIMEOUT',message:'Agent deadline exceeded',retryable:false,outcomeCertainty:'unknown'},usage:null}):attempt.result;
     void operation.then(raw=>{
      if(!admission)return;
      let value:Outcome;
      try{value=outcome(raw);}catch(e){entry.state='unknown';active--;void fail('ADAPTER_ENVELOPE_INVALID:'+String(e));return;}
      if(value.ok&&entry.spec.outputSchema!==undefined){try{assertSchema(entry.spec.outputSchema,value.output);}catch(e){value={ok:false,error:{code:'OUTPUT_INVALID',message:String(e),retryable:false,outcomeCertainty:'known_terminal'},usage:value.usage};}}
      if(!value.ok&&value.error.code==='NATIVE_TOOL_OUTCOME_UNKNOWN'){entry.state='unknown';active--;void fail(value.error.code+': '+value.error.message);return;}
      entry.state='terminal';active--;enqueue(entry.id,{...value,agentId:entry.agentId});schedule();
     },error=>{
      if(error instanceof AdmissionDeferred){entry.state='queued';entry.creation=undefined;entry.attempt=undefined;active--;if(options.journal?.paused?.()){if(idle)release();}else if(admission)schedule();return;}
      if(!admission)return;if(String(error).includes('INTERRUPTION_UNCONFIRMED')){entry.state='unknown';void fail(String(error));return;}entry.state='terminal';active--;enqueue(entry.id,{ok:false,error:{code:'OUTCOME_UNKNOWN',message:String(error),retryable:false,outcomeCertainty:'unknown'},usage:null,agentId:entry.agentId});schedule();
     }).catch(error=>{void fail('SETTLEMENT_ERROR:'+String(error));});
    },error=>{
     active--;if(String(error).includes('INTERRUPTION_UNCONFIRMED')){entry.state='unknown';void fail(String(error));return;}if(error instanceof AdmissionDeferred){entry.state='queued';entry.creation=undefined;if(options.journal?.paused?.()){if(idle)release();}else if(admission)schedule();return;}entry.state='terminal';if(admission){enqueue(entry.id,{ok:false,error:{code:'CREATE_UNKNOWN',message:String(error),retryable:false,outcomeCertainty:'unknown'},usage:null,agentId:entry.agentId});schedule();}
    }).catch(error=>{entry.state='unknown';void fail('ADAPTER_CONTRACT:'+String(error));});
   }
  }
  function onMessage(raw:unknown){
   const m=object(raw);exact(m,['v','runId','type','payload']);if(m.v!==1||typeof m.type!=='string')throw Error('PROTOCOL');const p=object(m.payload);
   if(m.type==='ready'){
    exact(p,[]);if(ready||m.runId!=='')throw Error('PROTOCOL_READY');ready=true;
    const start=()=>{if(closed||cleaning)return;try{if(options.journal?.signal?.aborted)throw Error('CONTROLLER_INTERRUPTED');options.journal?.assertAdmission?.();const cpuGrant=options.journal?.cpuGrant?.(null)??limits.cpuMs;startSent=true;arm();write('start',{source,bootstrap:GUEST_V1,input:{args,limits,info:{runId:options.runId,limits,argsPresent:options.args!==undefined,budget:options.budget??null,phases:declaredPhases,catalogSize:catalog.size}},validateOnly:!!options.validateOnly,cpuGrant});}catch(e){void fail(String(e));}};
    if(options.inspectDescriptors){if(!child.pid)throw Error('FD_INVENTORY_UNAVAILABLE');void inventoryDescriptors(child.pid).then(entries=>{if(closed||cleaning)return;result.descriptors=entries;start();},error=>fail(String(error)));}else start();
    return;
   }
   if(!startSent||m.runId!==options.runId)throw Error('PROTOCOL_STATE');
   if(m.type==='catalog'){exact(p,['id','offset']);if(!Number.isSafeInteger(p.id)||p.id!==++lastPage)throw Error('CATALOG_ARGUMENT');const page=catalog.pages.get(p.offset as number);if(!page)throw Error('CATALOG_ARGUMENT');const id=p.id as number;scriptRequests.add(id);guestPending.add(id);enqueue(id,{workflows:page});return;}
   if(m.type==='script'){exact(p,['id','path']);if(!Number.isSafeInteger(p.id)||p.id!==++lastId||typeof p.path!=='string')throw Error('SCRIPT_ARGUMENT');const id=p.id as number;scriptRequests.add(id);guestPending.add(id);void import('../library/run-scripts').then(async({readRunScript})=>{const source=await readRunScript(p.path as string,options.scriptDirectories??[]);validateSource(source);enqueue(id,{source:stripMeta(source),phases:metadataPhases(source)});}).catch(e=>enqueue(id,{message:String(e)},true));return;}
   if(m.type==='call'){
    exact(p,['id','spec']);if(!Number.isSafeInteger(p.id)||p.id!==++lastId)throw Error('CALL_SEQUENCE');
    if(!admission)return;
    guestPending.add(p.id as number);
    const outstanding=[...owned.values()].filter(e=>e.state!=='terminal').length;
    if(outstanding>=limits.calls||lastId>retainedCallLimit)throw Error('CALL_LIMIT');
    let s:AgentSpec;try{s=spec(p.spec);if(s.phase&&!result.phases.some(v=>v.id===s.phase))throw Error('UNKNOWN_PHASE');options.policy?.(s);}catch(e){const message=String(e);options.journal?.rejectedCall?.(p.id as number,p.spec,message);enqueue(p.id as number,{message},true);return;}
    options.journal?.beforeCall?.(p.id as number,s);
    const id=p.id as number,entry:Owned={id,agentId:'agent-'+id,spec:s,state:'queued',controller:new AbortController()};owned.set(id,entry);result.trace.push({type:'call',id,value:s});schedule();
   }else if(m.type==='phase'){
    if(p.state!==undefined){exact(p,['id','state']);const phase=result.phases.find(v=>v.id===p.id&&v.kind==='workflow');if(!phase||phase.state||!['done','failed'].includes(String(p.state)))throw Error('PHASE_STATE');phase.state=p.state as string;}
    else{exact(p,['id','name'],['parent','kind','callIndex']);if(p.id!=='phase-'+(result.phases.length+1)||typeof p.name!=='string'||!p.name||Buffer.byteLength(p.name)>4096||result.phases.length>=limits.phases)throw Error('PHASE_LIMIT');if(p.parent!==undefined&&!result.phases.some(v=>v.id===p.parent))throw Error('PHASE_PARENT');if(p.kind!==undefined&&(p.kind!=='workflow'||!Number.isSafeInteger(p.callIndex)||Number(p.callIndex)<1))throw Error('PHASE_WORKFLOW');result.phases.push(p as unknown as RuntimePhase);}
    options.journal?.activity?.('phase',p);
   }else if(m.type==='log'){
    exact(p,['message']);if(typeof p.message!=='string'||Buffer.byteLength(p.message)>limits.logBytes||result.logs.length>=limits.logs)throw Error('LOG_LIMIT');result.logs.push(p.message);
    options.journal?.activity?.('log',p);
   }else if(m.type==='fatal'){exact(p,['message']);if(typeof p.message!=='string')throw Error('PROTOCOL');void fail(p.message);}
   else if(m.type==='result'){exact(p,['ok','value']);if(typeof p.ok!=='boolean'||terminal)throw Error('PROTOCOL');canonical(p.value);terminal=p;}
   else if(m.type==='idle'){
    exact(p,['spentMs']);if(typeof p.spentMs!=='number'||!Number.isFinite(p.spentMs)||p.spentMs<0||p.spentMs>limits.cpuMs+limits.sliceMs)throw Error('CPU_ACCOUNTING');options.journal?.cpuSettled?.(p.spentMs);clearTimeout(watchdog);idle=true;
    if(terminal){
     if(!terminal.ok){void fail('GUEST_EXCEPTION:'+canonical(terminal.value));return;}
     if(guestPending.size||[...owned.values()].some(e=>e.state!=='terminal')){void fail('UNJOINED_WORK');return;}
     admission=false;child.stdin.end();
    }else release();
   }else throw Error('PROTOCOL_TYPE');
  }
  child.stdin.on('error',()=>{});
  child.stdout.on('data',(chunk:Buffer)=>{if(cleaning||closed)return;try{for(const m of decoder.push(chunk))onMessage(m);}catch(e){void fail(String(e));}});
  child.stderr.on('data',(chunk:Buffer)=>{result.stderr+=(chunk.toString());if(result.stderr.length>16384)result.stderr=result.stderr.slice(0,16384);void fail('NATIVE_STDERR');});
  child.on('error',e=>void fail(String(e)));
  child.on('close',(code,signal)=>{
   if(cleaning||closed)return;
   try{decoder.end();}catch(e){void fail(String(e));return;}
   if(result.error||code!==0||signal||!terminal?.ok){void fail('WORKER_EXIT');return;}
   result.state='succeeded';result.value=terminal.value as JSONValue;finish();
  });
  // The execution watchdog starts only when a ready worker receives guest work.
  // Process scheduling, sanitizer loading and FD sanitation are not guest execution.
  watchdog=setTimeout(()=>void fail("WORKER_STARTUP_TIMEOUT"),options.startupMs??30_000);deadline=setTimeout(()=>void fail("ACTIVE_DEADLINE"),options.deadlineMs??86400000);
  let sampling=false;sampler=setInterval(()=>{if(sampling||closed||!child.pid)return;sampling=true;execFile('/bin/ps',['-o','rss=','-p',String(child.pid)],{env:{},timeout:300,maxBuffer:1024},(error,stdout)=>{sampling=false;if(error||closed)return;const rss=Number(stdout.trim())*1024;if(Number.isFinite(rss)){result.peakRss=Math.max(result.peakRss,rss);if(rss>limits.rss)void fail('RSS_LIMIT');}});},RSS_SAMPLE_MS);
  options.journal?.signal?.addEventListener('abort',()=>void fail('CONTROLLER_INTERRUPTED'),{once:true});
  // Source admission waits for native sanitation-ready and requested inventory.
 });}finally{releaseWorkflow();}
}
