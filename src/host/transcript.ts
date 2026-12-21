import type {Context} from '@opencode/plugin/promise/plugin';
import type {Outcome} from '../contracts/v1';

type Messages=Awaited<ReturnType<Context['session']['context']>>;
type Marker=Extract<Messages[number],{type:'compaction';status:'completed'}>;
interface Observation {messages?:Messages;boundary?:number;loss?:string;pending?:Promise<unknown>}
export const NATIVE_INPUT_HISTORY_UNAVAILABLE='NATIVE_INPUT_HISTORY_UNAVAILABLE';
export function nativeHistoryFailure(error:unknown):Extract<Outcome,{ok:false}>|undefined{
 if(error instanceof Error&&error.message.startsWith(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '))return {ok:false,error:{code:NATIVE_INPUT_HISTORY_UNAVAILABLE,message:'OpenCode compacted the agent’s context before Ultracode had observed its earlier history. Ultracode cannot verify which inputs the agent received, so the result was not accepted. Retrying the workflow in place reruns this agent.',retryable:false,outcomeCertainty:'unknown'},usage:null};
}
const unavailable=(reason:string)=>Error(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '+reason);
const sameMarker=(a:Extract<Messages[number],{type:'compaction'}>,b:Marker)=>a.id===b.id&&a.reason===b.reason&&a.time.created===b.time.created;

export class Transcripts {
 private views=new Map<string,Observation>();
 track(sessionID:string){if(!this.views.has(sessionID))this.views.set(sessionID,{});}
 forget(sessionID:string){const view=this.views.get(sessionID);if(view)view.messages=undefined;this.views.delete(sessionID);}
 clear(){for(const id of this.views.keys())this.forget(id);}
 async read(ctx:Context,sessionID:string){
  const observed=this.views.get(sessionID);
  const fetch=async()=>{
   if(observed?.loss)throw unavailable(observed.loss);
   const fresh=await ctx.session.context({sessionID});
   return this.apply(fresh,this.views.get(sessionID)===observed?observed:undefined);
  };
  if(!observed)return fetch();
  // Order the fetch as well as the join; a released view cannot be restored by its queue.
  const work=observed.pending?observed.pending.then(fetch,fetch):fetch();observed.pending=work;
  try{return await work;}finally{if(observed.pending===work)observed.pending=undefined;}
 }
 private lose(current:Observation|undefined,reason:string):never{
  if(current){current.messages=undefined;current.loss=reason;}
  throw unavailable(reason);
 }
 private apply(fresh:Messages,current?:Observation):Messages{
  const marker=fresh[0];
  if(marker?.type!=='compaction'||marker.status!=='completed'){
   if(current?.boundary!==undefined)this.lose(current,'compaction boundary disappeared');
   if(current)current.messages=fresh;
   return fresh;
  }
  const previous=current?.messages;
  if(!current||!previous)return this.lose(current,'no observed prefix');
  // Completion updates the running marker in place; a previous join only proves its own completed marker.
  const boundary=current.boundary??-1,known=previous[boundary];
  const index=known?.type==='compaction'&&sameMarker(known,marker)?boundary:
   previous.findIndex((m,i)=>i>=boundary&&m.type==='compaction'&&m.status==='running'&&sameMarker(m,marker));
  if(index>=0){
   const prefix=previous.slice(0,index),ids=new Set(prefix.map(m=>m.id));
   if(!fresh.some(m=>ids.has(m.id))){current.boundary=index;current.messages=[...prefix,...fresh];return current.messages;}
  }
  return this.lose(current,index<0?'compaction boundary was not witnessed':'compaction boundary overlaps its prefix');
 }
}
