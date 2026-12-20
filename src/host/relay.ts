import type {Context} from '@opencode/plugin/promise/plugin';
import {Provider,Model} from '@opencode/plugin';
import {modelLookup} from './models';
/** In-process model behind workflow run sessions: it holds one turn open for the whole run and answers with the result. */
export const RELAY_PROVIDER='ultracode-relay',RELAY_MODEL='relay';
const SESSION_HEADER='x-ultracode-relay-session',KIND_HEADER='x-ultracode-relay-kind';
export interface RelayOwner {
 /** Text a turn of this session answers with now; undefined holds the turn open; null means another owner's session. */
 answer(sessionID:string):Promise<string|undefined|null>;
 /** The host cancelled a held turn (user interrupt, shutdown or reload); the owner decides which it was. */
 cancelled(sessionID:string):void;
}
interface Registry {gates:Map<string,(text:string)=>void>;owners:Set<RelayOwner>}
const globals=globalThis as typeof globalThis&{[key:symbol]:unknown};
const registryKey=Symbol.for('ultracode.relay.v1');
globals[registryKey]??={gates:new Map(),owners:new Set()} satisfies Registry;
/** Process-wide, so held turns outlive a plugin reload and every project store shares one model. */
export const relay=globals[registryKey] as Registry;
const UNOWNED='This Ultracode workflow run session has no active workflow.';
async function answer(sessionID:string){for(const owner of relay.owners){const text=await owner.answer(sessionID).catch(()=>null);if(text!==null)return text;}return UNOWNED;}
/** Answers a held turn with its final text; false when this process holds no turn for the session. */
export function releaseHeld(sessionID:string,text:string){const gate=relay.gates.get(sessionID);if(!gate)return false;gate(text);return true;}
export function isHeld(sessionID:string){return relay.gates.has(sessionID);}
type StreamOptions={headers?:Record<string,string|undefined>;abortSignal?:AbortSignal};
const usage={inputTokens:{total:0,noCache:0,cacheRead:0,cacheWrite:0},outputTokens:{total:0,text:0,reasoning:0}};
function languageModel(modelId:string){
 return {specificationVersion:'v3' as const,provider:RELAY_PROVIDER,modelId,supportedUrls:{},
  async doGenerate():Promise<never>{throw Error('ULTRACODE_RELAY_STREAM_ONLY');},
  async doStream(options:StreamOptions){
   const sessionID=options.headers?.[SESSION_HEADER]??'',kind=options.headers?.[KIND_HEADER]??'primary';
   let settled=false,gate:((text:string)=>void)|undefined;
   const forget=()=>{if(gate&&relay.gates.get(sessionID)===gate)relay.gates.delete(sessionID);};
   const cancelled=()=>{if(settled)return;settled=true;forget();for(const owner of relay.owners)owner.cancelled(sessionID);};
   const stream=new ReadableStream({async start(controller){
    controller.enqueue({type:'stream-start',warnings:[]});
    const emit=(text:string)=>{if(settled)return;settled=true;forget();try{controller.enqueue({type:'text-start',id:'relay'});controller.enqueue({type:'text-delta',id:'relay',delta:text});controller.enqueue({type:'text-end',id:'relay'});controller.enqueue({type:'finish',usage,finishReason:{unified:'stop',raw:'stop'}});controller.close();}catch{/* the host already cancelled this turn */}};
    // Titles and other auxiliary requests never hold.
    if(kind!=='primary'||!sessionID){emit('Ultracode workflow');return;}
    const text=await answer(sessionID);if(settled)return;if(text!==undefined){emit(text);return;}
    gate=emit;relay.gates.set(sessionID,gate);
    const abort=()=>{cancelled();try{controller.close();}catch{}};
    if(options.abortSignal?.aborted)abort();
    else options.abortSignal?.addEventListener('abort',abort,{once:true});
   },cancel(){cancelled();}});
   return {stream};
  }};
}
async function register(ctx:Context){
 const id=Provider.ID.make(RELAY_PROVIDER),registrations:{dispose():Promise<void>}[]=[];
 // Deprecated status and non-text capabilities keep the relay out of model pickers, defaults and title selection.
 const model={...Model.Info.default(id,Model.ID.make(RELAY_MODEL)),name:'Ultracode workflow relay',status:'deprecated',capabilities:{tools:false,input:[RELAY_PROVIDER],output:[RELAY_PROVIDER]},limit:{context:1_000_000_000,output:1_000_000}} as unknown as Model.Info;
 try{
  registrations.push(await ctx.provider.transform(editor=>editor.add({info:{...Provider.Info.empty(id),name:'Ultracode',activation:'enabled',package:'aisdk:'+RELAY_PROVIDER,settings:{}} as Provider.Info,models:[model]})));
  registrations.push(await ctx.aisdk.hook('sdk',event=>{if(event.package===RELAY_PROVIDER)event.sdk={languageModel:(modelId:string)=>languageModel(modelId)};}));
  registrations.push(await ctx.session.hook('model.request',event=>{if(String(event.model.providerID)!==RELAY_PROVIDER)return;event.headers[SESSION_HEADER]=String(event.sessionID);event.headers[KIND_HEADER]=event.kind;}));
  // Some hosts report an interrupted turn without cancelling the provider stream.
  if(ctx.event?.subscribe){
   const controller=new AbortController();
   registrations.push({async dispose(){controller.abort();}});
   void (async()=>{
    for await(const event of ctx.event.subscribe({signal:controller.signal})){
     if(controller.signal.aborted)return;
     if(event.type!=='session.execution.interrupted')continue;
     const sessionID=event.data.sessionID;
     if(!releaseHeld(sessionID,''))continue;
     for(const owner of relay.owners)owner.cancelled(sessionID);
    }
   })().catch(()=>{/* Stream cancellation remains available on hosts without events. */});
  }
 }catch(error){for(const registration of registrations.reverse())await registration.dispose().catch(()=>{});throw error;}
 return {dispose:async()=>{for(const registration of registrations.reverse())await registration.dispose().catch(()=>{});}};
}
const installs=new WeakMap<object,{count:number;ready:Promise<{dispose():Promise<void>}>}>();
/** Registers the relay provider and model once per host location; the last dispose removes them. */
export async function installRelay(ctx:Context){
 const key=ctx.provider as object;let entry=installs.get(key);if(!entry){entry={count:0,ready:register(ctx)};installs.set(key,entry);}
 const current=entry;current.count++;
 let registration:{dispose():Promise<void>};try{registration=await current.ready;}catch(error){current.count--;if(installs.get(key)===current)installs.delete(key);throw error;}
 let disposed=false;
 return {async dispose(){if(disposed)return;disposed=true;current.count--;if(current.count===0){if(installs.get(key)===current)installs.delete(key);await registration.dispose();}}};
}
/** The host catalog finishes loading after plugin setup; a run session turn must not start before the relay model resolves. */
export async function relayReady(ctx:Context,timeoutMs=30_000){
 const deadline=Date.now()+timeoutMs;
 // Read-only lookup: a catalog transform probe makes the host rebuild its catalog and every tab refetch models.
 const lookup=modelLookup(ctx,RELAY_PROVIDER,RELAY_MODEL);
 for(;;){const final=Date.now()>=deadline;if(await lookup(final))return true;if(final)return false;await Bun.sleep(100);}
}
