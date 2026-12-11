import { canonical, exact, object, parseJSON, type JSONValue } from './json';
import { validateSchema } from './schema';
export const LIMITS = Object.freeze({ heap:256*1024*1024, stack:512*1024, cpuMs:30_000, sliceMs:250, watchdogMs:2_000, rss:512*1024*1024, calls:4096, inputs:4096, logs:10000, logBytes:4096, phases:256, concurrency:16 });
export type Limits = { -readonly [K in keyof typeof LIMITS]: number };
export interface AgentSpec { label:string; role:string; prompt:string; isolation?:'worktree'; effort?:'low'|'medium'|'high'|'xhigh'|'max'; model?:string; phase?:string; workspace?:string; outputSchema?:unknown; timeoutMs?:number; stallMs?:number }
export function spec(value:unknown): AgentSpec {
  canonical(value); const r=object(value);
  exact(r,['label','role','prompt'],['isolation','effort','model','phase','workspace','outputSchema','timeoutMs','stallMs']);if(r.isolation!==undefined&&r.isolation!=='worktree')throw Error('ISOLATION_ARGUMENT');
  for(const k of ['label','role','prompt','model','phase','workspace']) if ((['label','role','prompt'].includes(k) || r[k]!==undefined) && (typeof r[k]!=='string' || !r[k])) throw Error('ARGUMENT_INVALID:'+k);
  if(r.timeoutMs!==undefined && (!Number.isSafeInteger(r.timeoutMs) || (r.timeoutMs as number)<1)) throw Error('ARGUMENT_INVALID:timeoutMs');
  if(r.stallMs!==undefined)validateStallMs(r.stallMs);
  if(r.effort!==undefined&&!['low','medium','high','xhigh','max'].includes(String(r.effort)))throw Error('ARGUMENT_INVALID:effort');
  if(r.outputSchema!==undefined) validateSchema(r.outputSchema);
  return r as unknown as AgentSpec;
}
export const DEFAULT_STALL_MS=600000;
export function validateStallMs(value:unknown):number {if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>86400000)throw Error('ARGUMENT_INVALID:stallMs');return value;}
/** Tool calls one agent attempt may start (nested Code Mode calls included) before it is interrupted; 0 disables. */
export const DEFAULT_MAX_TOOL_CALLS=3000;
export function validateMaxToolCalls(value:unknown):number {if(value===undefined)return DEFAULT_MAX_TOOL_CALLS;if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0||value>1000000)throw Error('MAX_TOOL_CALLS: integer from 0 to 1000000');return value;}
export type Certainty = 'not_started'|'known_terminal'|'unknown';
export type Usage = null | { inputTokens?:number; outputTokens?:number; cost?:number };
export type Outcome = {ok:true; output:JSONValue; usage:Usage} | {ok:false; error:{code:string; message:string; output?:string; limit?:import('../host/limits').ProviderLimit; retryable:boolean; outcomeCertainty:Certainty}; usage:Usage};
export function outcome(input:unknown): Outcome {
  canonical(input); const r=object(input); if(typeof r.ok!=='boolean') throw Error('OUTCOME_INVALID');
  exact(r,r.ok?['ok','output','usage']:['ok','error','usage']);
  if(r.usage!==null) { const u=object(r.usage); exact(u,[],['inputTokens','outputTokens','cost']); for(const n of Object.values(u)) if(typeof n!=='number'||!Number.isFinite(n)||n<0) throw Error('USAGE_INVALID'); }
  if(!r.ok) { const e=object(r.error); exact(e,['code','message','retryable','outcomeCertainty'],['output','limit']);if(e.limit!==undefined){const l=object(e.limit);exact(l,['provider','model','message','resetAt'],['status']);if(typeof l.provider!=='string'||typeof l.model!=='string'||typeof l.message!=='string'||typeof l.resetAt!=='number'||!Number.isFinite(l.resetAt)||(l.status!==undefined&&typeof l.status!=='number'))throw Error('OUTCOME_INVALID');}if(e.output!==undefined&&(typeof e.output!=='string'||e.output.length>16384))throw Error('OUTCOME_INVALID'); if(typeof e.code!=='string'||typeof e.message!=='string'||typeof e.retryable!=='boolean'||!['not_started','known_terminal','unknown'].includes(String(e.outcomeCertainty))) throw Error('OUTCOME_INVALID'); }
  return r as unknown as Outcome;
}
export function effectiveLimits(value:unknown = {}): Limits {
 const r=object(value), limits:Limits={...LIMITS};
 for(const [k,v] of Object.entries(r)) { if(!Object.hasOwn(limits,k)||typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>limits[k as keyof Limits]) throw Error('LIMIT_CONFIG'); limits[k as keyof Limits]=v; }
 return limits;
}
// The complete envelope, not just its payload, is capped at 1 MiB.
export const FRAME_BYTES = 1024*1024;
export interface Message { v:1; runId:string; type:string; payload:Record<string,unknown> }
const fields:Record<string,[string[],string[]]>={ready:[[],[]],start:[['source','bootstrap','input','validateOnly','cpuGrant'],[]],call:[['id','spec'],[]],script:[['id','path'],[]],catalog:[['id','offset'],[]],reply:[['id','text','cpuGrant'],[]],result:[['ok','value'],[]],fatal:[['message'],[]],idle:[['spentMs'],[]],log:[['message'],[]],phase:[['id','name'],[]]};
export function message(input:unknown, runId:string): Message {
 const r=object(input); exact(r,['v','runId','type','payload']);
 if(r.v!==1||r.runId!==runId||typeof r.type!=='string'||!Object.hasOwn(fields,r.type)) throw Error('PROTOCOL');
 const p=object(r.payload), f=fields[r.type]; exact(p,f[0],f[1]);
 if(['call','reply'].includes(r.type) && (!Number.isSafeInteger(p.id)||(p.id as number)<1)) throw Error('PROTOCOL');
 if(r.type==='result'&&typeof p.ok!=='boolean')throw Error('PROTOCOL');
 if(r.type==='reply'&&typeof p.text!=='string')throw Error('PROTOCOL');
 if(['start','reply'].includes(r.type)&&(!Number.isSafeInteger(p.cpuGrant)||(p.cpuGrant as number)<1||(p.cpuGrant as number)>30000))throw Error('PROTOCOL_CPU_GRANT');
 if(r.type==='idle'&&(typeof p.spentMs!=='number'||!Number.isFinite(p.spentMs)||p.spentMs<0))throw Error('PROTOCOL_CPU_USAGE');
 if(r.type==='start'){if(typeof p.source!=='string'||typeof p.bootstrap!=='string'||typeof p.validateOnly!=='boolean')throw Error('PROTOCOL');const i=object(p.input);exact(i,['args','limits','info']);effectiveLimits(i.limits);canonical(i.args);}
 if(['fatal','log'].includes(r.type)&&typeof p[r.type==='fatal'?'message':'message']!=='string') throw Error('PROTOCOL');
 if(r.type==='phase'&&(typeof p.id!=='string'||typeof p.name!=='string')) throw Error('PROTOCOL');
 canonical(p,FRAME_BYTES); return r as unknown as Message;
}
export function encode(runId:string,type:string,payload:Record<string,unknown>={}):Buffer {
 const text=canonical(message({v:1,runId,type,payload},runId),FRAME_BYTES);
 const body=Buffer.from(text), header=Buffer.alloc(4); header.writeUInt32BE(body.length); return Buffer.concat([header,body]);
}
export class Decoder {
 private buffer=Buffer.alloc(0);
 push(chunk:Uint8Array):Message[] {
  const out:Message[]=[];
  // Bound each append; stream chunks are not trusted length declarations.
  for(let offset=0;offset<chunk.length;) {
   const need=this.buffer.length<4?4-this.buffer.length:4+this.buffer.readUInt32BE()-this.buffer.length;
   const n=Math.min(need,chunk.length-offset); this.buffer=Buffer.concat([this.buffer,chunk.subarray(offset,offset+n)]); offset+=n;
   if(this.buffer.length>=4) { const size=this.buffer.readUInt32BE(); if(!size||size>FRAME_BYTES) throw Error('FRAME_LIMIT'); if(this.buffer.length===size+4) { out.push(parseJSON(new TextDecoder('utf-8',{fatal:true}).decode(this.buffer.subarray(4)),FRAME_BYTES) as unknown as Message); this.buffer=Buffer.alloc(0); } }
  }
  return out;
 }
 end():void {if(this.buffer.length) throw Error('TRUNCATED_FRAME');}
}
