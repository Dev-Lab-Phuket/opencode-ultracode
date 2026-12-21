import type {Prepared} from '../supervisor/controller';
import type {Usage} from '../contracts/v1';
import {canonical} from '../contracts/json';
import type {Store} from '../storage/store';
import {inspectionExpiredAt,expiredInspection} from '../storage/retention-store';
export const INSPECTION_BYTES=128*1024;
const clip=(value:string,max=1024)=>value.length>max?value.slice(0,Math.max(0,max-' [truncated]'.length))+' [truncated]'.slice(0,max):value;
/** Only optional presentation summaries are shortened; journal evidence and result artifacts are untouched. */
export function boundInspection(value:PublicInspection,maxBytes=INSPECTION_BYTES):PublicInspection {
 if(maxBytes<16384)value={...value,incomplete:value.incomplete||value.tools.some(t=>(t.input?.length??0)>256||(t.result?.length??0)>256),tools:value.tools.map(t=>({...t,...(t.input?{input:clip(t.input,256)}:{}),...(t.result?{result:clip(t.result,256)}:{})}))};
 const result={...value,tools:[] as PublicInspection['tools']},sizes=value.tools.map(tool=>Buffer.byteLength(JSON.stringify(tool))+1);let bytes=Buffer.byteLength(JSON.stringify(result)),start=value.tools.length;
 // Allocate newest summaries first; leave room for explicit truncation/warning metadata.
 for(let i=value.tools.length-1;i>=0;i--){if(bytes+sizes[i]!>maxBytes-512)break;bytes+=sizes[i]!;start=i;}
 result.tools=value.tools.slice(start);result.incomplete=value.incomplete||start>0;if(Buffer.byteLength(JSON.stringify(result))>maxBytes)throw Error('INSPECTION_METADATA_SIZE');return result;
}
/** Bound the whole refresh response, not just each tool/input string. */
export function boundInspections(values:PublicInspection[]):PublicInspection[]{
 const budget=768*1024;let omitted=0,metadataBytes=0,start=values.length;
 for(let i=values.length-1;i>=0;i--){const bytes=Buffer.byteLength(JSON.stringify({...values[i],tools:[]}))+513;if(metadataBytes+bytes>budget)break;metadataBytes+=bytes;start=i;}
 if(start){omitted=start;values=values.slice(start).map(value=>({...value,incomplete:true,warning:clip((value.warning?value.warning+' ':'')+'INSPECTION_TRUNCATED: '+omitted+' earlier inspections omitted from this response; attempt history is retained.',512)}));}
 const base=values.map(value=>({...value,tools:[] as PublicInspection['tools']})),available=Math.max(0,budget-Buffer.byteLength(JSON.stringify(base))-values.length*512),share=Math.floor(available/Math.max(1,values.length));
 const result=values.map(value=>boundInspection(value,Math.min(INSPECTION_BYTES,Buffer.byteLength(JSON.stringify({...value,tools:[]}))+share+512)));canonical(result,budget);return result;
}
export function attemptInspection(store:Store,runId:string,attemptId:string,expired=inspectionExpiredAt(store,runId),ordinal?:number):PublicInspection|null {
 const row=(store.db.query('SELECT payload FROM native_attempt_details WHERE run_id=? AND attempt_id=?').get(runId,attemptId)??(ordinal===undefined?store.db.query('SELECT payload FROM native_inspection WHERE run_id=? AND attempt_id=? LIMIT 1').get(runId,attemptId):store.db.query('SELECT payload FROM native_inspection WHERE run_id=? AND ordinal=? AND attempt_id=?').get(runId,ordinal,attemptId))) as {payload:string}|null;return row?JSON.parse(expired===null?row.payload:expiredInspection(row.payload,expired)) as PublicInspection:null;
}
const summary=(value:unknown)=>{try{const text=canonical(value??null);return text.length>8192?text.slice(0,8192)+' [truncated]':text;}catch{return 'Unavailable';}};
export function toolResult(raw:unknown):string|undefined{
 const part=raw as {output?:unknown;result?:unknown;state?:{output?:unknown;result?:unknown;content?:unknown;error?:unknown}};
 const value=part.state?.output??part.state?.result??part.state?.content??part.output??part.result??part.state?.error;
 if(value===undefined||value===null)return undefined;
 const text=(v:unknown):string=>typeof v==='string'?v:Array.isArray(v)?v.map(item=>{const content=item as {type?:string;text?:string};return content.type==='text'&&typeof content.text==='string'?content.text:'';}).filter(Boolean).join('\n'):v&&typeof v==='object'&&'content' in v?text((v as {content:unknown}).content):summary(v);
 return clip(text(value),4096);
}
export interface NativeInspection {retry?:{attempt:number;at:number;reason:string;status?:number};diagnostic?:{code:string;polls:number;unchangedMs:number;suspended:boolean;outcome:string|null};permissions:unknown[];activity:unknown[];usage:Usage;value?:unknown;session:{metadata?:Record<string,unknown>;outcome?:string;model?:{providerID:string;id:string;variant?:string}}}
export interface InspectableAdapter {inspect?(prepared:Prepared,readOnly?:boolean):Promise<NativeInspection>}
export interface PublicInspection {detailsExpiredAt?:number;warning?:string;providerRetry?:{attempt:number;at:string;reason:string;status?:number};diagnostic?:NativeInspection['diagnostic'];effort?:string;effortNote?:string;model?:{providerID:string;id:string;variant?:string};toolsTotal?:number;agentId:string;attemptId:string;state:string;permissions:number;tools:{id:string;name:string;state:string;title?:string;input?:string;result?:string}[];usage:Usage;observedAt:string;incomplete:boolean}
export function publicInspection(p:Prepared,input:NativeInspection):PublicInspection{
 const tools=input.activity.slice(-1000).map((raw,index)=>{const tool=raw as {id?:string;tool?:string;name?:string;title?:unknown;state?:{status?:string;input?:unknown;title?:unknown;metadata?:{title?:unknown}}};const title=tool.state?.title??tool.title??tool.state?.metadata?.title,result=toolResult(raw);return {id:clip(tool.id??'tool-'+index),name:clip(tool.tool??tool.name??'Unknown'),state:clip(tool.state?.status??'unknown'),...(typeof title==='string'&&title.trim()?{title:title.trim().slice(0,240)}:{}),input:summary(tool.state?.input),...(result!==undefined?{result}:{})};});
 const metadata=input.session.metadata?.ultracode as {effort?:unknown;effortNote?:unknown;model?:NativeInspection['session']['model']}|undefined;const note=metadata?.effortNote,model=input.session.model??metadata?.model;return boundInspection({...(typeof metadata?.effort==='string'?{effort:clip(metadata.effort)}:{}),toolsTotal:input.activity.length,...(input.retry?{providerRetry:{...input.retry,reason:clip(input.retry.reason),at:new Date(input.retry.at).toISOString()}}:{}),...(input.diagnostic?{diagnostic:input.diagnostic}:{}),...(typeof note==='string'?{effortNote:clip(note)}:{}),...(model?{model}:{}),agentId:'agent-'+p.ordinal,attemptId:p.attemptId,state:input.session.outcome??'running',permissions:input.permissions.length,tools,usage:input.usage,observedAt:new Date().toISOString(),incomplete:input.activity.length>1000||tools.some(t=>t.input?.includes('[truncated]')||t.result?.includes('[truncated]'))});
}
