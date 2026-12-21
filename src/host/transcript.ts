import type {Context} from '@opencode/plugin/promise/plugin';
import type {Outcome} from '../contracts/v1';

type Messages=Awaited<ReturnType<Context['session']['context']>>;
type Marker=Extract<Messages[number],{type:'compaction';status:'completed'}>;
interface Observation {messages?:Messages;boundary?:number;read:number;applied:number}
export const NATIVE_INPUT_HISTORY_UNAVAILABLE='NATIVE_INPUT_HISTORY_UNAVAILABLE';
export function nativeHistoryFailure(error:unknown):Extract<Outcome,{ok:false}>|undefined{
 if(error instanceof Error&&error.message.startsWith(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '))return {ok:false,error:{code:NATIVE_INPUT_HISTORY_UNAVAILABLE,message:'OpenCode compacted the agent’s context before Ultracode had observed its earlier history. Ultracode cannot verify which inputs the agent received, so the result was not accepted. Retrying the workflow in place reruns this agent.',retryable:false,outcomeCertainty:'unknown'},usage:null};
}
const unavailable=(reason:string)=>Error(NATIVE_INPUT_HISTORY_UNAVAILABLE+': '+reason);
const sameMarker=(a:Extract<Messages[number],{type:'compaction'}>,b:Marker)=>a.id===b.id&&a.reason===b.reason&&a.time.created===b.time.created;

// Only presentation and unowned lead reads may use the active view without a proven prefix.
export const readActiveTranscript=(ctx:Context,sessionID:string)=>ctx.session.context({sessionID});
export class Transcripts {
 private views=new Map<string,Observation>();
 track(sessionID:string){if(!this.views.has(sessionID))this.views.set(sessionID,{read:0,applied:0});}
 forget(sessionID:string){this.views.delete(sessionID);}
 clear(){this.views.clear();}
 async read(ctx:Context,sessionID:string){
  const observed=this.views.get(sessionID),read=observed?++observed.read:0,fresh=await readActiveTranscript(ctx,sessionID);
  // An older in-flight read must not restore a prefix invalidated by a later read.
  const current=observed&&read>=observed.applied?observed:undefined;if(current)current.applied=read;
  const marker=fresh[0];
  if(marker?.type!=='compaction'||marker.status!=='completed'){
   if(current){current.messages=fresh;current.boundary=undefined;}
   return fresh;
  }
  const previous=current?.messages;
  if(!current||!previous)throw unavailable('no observed prefix');
  // Completion updates the running marker in place; a previous join only proves its own completed marker.
  const boundary=current.boundary??-1,known=previous[boundary];
  const index=known?.type==='compaction'&&sameMarker(known,marker)?boundary:
   previous.findIndex((m,i)=>i>=boundary&&m.type==='compaction'&&m.status==='running'&&sameMarker(m,marker));
  if(index>=0){
   const prefix=previous.slice(0,index),ids=new Set(prefix.map(m=>m.id));
   if(!fresh.some(m=>ids.has(m.id))){current.boundary=index;current.messages=[...prefix,...fresh];return current.messages;}
  }
  current.messages=undefined;
  throw unavailable(index<0?'compaction boundary was not witnessed':'compaction boundary overlaps its prefix');
 }
}
