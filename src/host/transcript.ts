import type {Context} from '@opencode/plugin/promise/plugin';
import type {Outcome} from '../contracts/v1';

type Messages=Awaited<ReturnType<Context['session']['context']>>;
type Marker=Extract<Messages[number],{type:'compaction';status:'completed'}>;
interface Observation {messages?:Messages;boundary?:number;pending?:Promise<unknown>}
interface View {messages:Messages;loss?:string;compacted?:true}
export const NATIVE_INPUT_HISTORY_UNAVAILABLE='NATIVE_INPUT_HISTORY_UNAVAILABLE';
export function nativeHistoryFailure(error:unknown):Extract<Outcome,{ok:false}>|undefined{
 if(error instanceof Error&&error.message.startsWith(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '))return {ok:false,error:{code:NATIVE_INPUT_HISTORY_UNAVAILABLE,message:'OpenCode compacted the agent’s context before Ultracode had observed its earlier history. Ultracode cannot verify which inputs the agent received, so the result was not accepted. Retrying the workflow in place reruns this agent.',retryable:false,outcomeCertainty:'unknown'},usage:null};
}
const unavailable=(reason:string)=>Error(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '+reason);
const sameMarker=(a:Extract<Messages[number],{type:'compaction'}>,b:Marker)=>a.id===b.id&&a.reason===b.reason&&a.time.created===b.time.created;

export const readActiveTranscript=(ctx:Context,sessionID:string)=>ctx.session.context({sessionID});
export class Transcripts {
 private views=new Map<string,Observation>();
 track(sessionID:string){if(!this.views.has(sessionID))this.views.set(sessionID,{});}
 forget(sessionID:string){const view=this.views.get(sessionID);if(view)view.messages=undefined;this.views.delete(sessionID);}
 clear(){for(const id of this.views.keys())this.forget(id);}
 async read(ctx:Context,sessionID:string){
  const {messages,loss}=await this.readView(ctx,sessionID);if(loss)throw unavailable(loss);return messages;
 }
 /** Relay evidence may use a visible suffix, but a miss in it cannot prove absence. */
 async readView(ctx:Context,sessionID:string):Promise<View>{
  const observed=this.views.get(sessionID);
  const fetch=async()=>{const fresh=await readActiveTranscript(ctx,sessionID);return this.apply(fresh,this.views.get(sessionID)===observed?observed:undefined);};
  if(!observed)return fetch();
  // Order the fetch as well as the join; a released view cannot be restored by its queue.
  const work=observed.pending?observed.pending.then(fetch,fetch):fetch();observed.pending=work;
  try{return await work;}finally{if(observed.pending===work)observed.pending=undefined;}
 }
 private apply(fresh:Messages,current?:Observation):View{
  const marker=fresh[0];
  if(marker?.type!=='compaction'||marker.status!=='completed'){
   if(current){current.messages=fresh;current.boundary=undefined;}
   return {messages:fresh};
  }
  const previous=current?.messages;
  if(!current||!previous)return {messages:fresh,compacted:true,loss:'no observed prefix'};
  // Completion updates the running marker in place; a previous join only proves its own completed marker.
  const boundary=current.boundary??-1,known=previous[boundary];
  const index=known?.type==='compaction'&&sameMarker(known,marker)?boundary:
   previous.findIndex((m,i)=>i>=boundary&&m.type==='compaction'&&m.status==='running'&&sameMarker(m,marker));
  if(index>=0){
   const prefix=previous.slice(0,index),ids=new Set(prefix.map(m=>m.id));
   if(!fresh.some(m=>ids.has(m.id))){current.boundary=index;current.messages=[...prefix,...fresh];return {messages:current.messages,compacted:true};}
  }
  current.messages=undefined;
  return {messages:fresh,compacted:true,loss:index<0?'compaction boundary was not witnessed':'compaction boundary overlaps its prefix'};
 }
}
