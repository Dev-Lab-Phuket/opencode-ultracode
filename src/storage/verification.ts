import type {Store} from './store';
import {canonical} from '../contracts/json';
export interface VerificationFailure {command:string;exitCode:number;outputExcerpt:string;source:string}
export type VerificationReceipt=VerificationFailure;
export const commandIdentity=(command:string)=>command.trim();
/** Extract every explicit integer receipt, including JSON final text; never infer from prose. */
export function verificationReceipts(value:unknown,source:string):VerificationReceipt[]{
 const receipts:VerificationReceipt[]=[];
 const visit=(node:unknown,depth:number)=>{if(depth>64)return;if(typeof node==='string'){try{visit(JSON.parse(node),depth+1);}catch{}return;}if(!node||typeof node!=='object')return;if(Array.isArray(node)){for(const item of node)visit(item,depth+1);return;}const record=node as Record<string,unknown>;
 if(typeof record.command==='string'&&commandIdentity(record.command)&&Number.isInteger(record.exitCode)){const output=record.outputExcerpt??record.output??record.stderr;receipts.push({command:record.command,exitCode:record.exitCode as number,outputExcerpt:typeof output==='string'?output.slice(0,4096):'[output unavailable]',source});}
 for(const item of Object.values(record))visit(item,depth+1);
 };visit(value,0);return receipts;
}
export function verificationFailures(value:unknown,source:string):VerificationFailure[]{return [...new Map(verificationReceipts(value,source).filter(r=>r.exitCode!==0).map(r=>[canonical(r),r])).values()];}
export interface VerificationSource {source:string;value?:unknown;readable:boolean}
/** Sources are current physical attempt results in release order, with the final value last. */
export function reconcileVerification(sources:VerificationSource[],history:VerificationFailure[]){
 const latest=new Map<string,VerificationReceipt>(),unknown:string[]=[];
 const known=new Set(sources.filter(s=>s.readable).map(s=>s.source));
 // Unmapped or missing failure sources are not safe to supersede with an unrelated receipt.
 const unresolved=history.filter(f=>!known.has(f.source));
 for(const source of sources){if(!source.readable){unknown.push(source.source);continue;}const receipts=verificationReceipts(source.value,source.source);
  for(const failure of history.filter(f=>f.source===source.source))if(!receipts.some(r=>commandIdentity(r.command)===commandIdentity(failure.command)&&r.exitCode===failure.exitCode)){unresolved.push(failure);unknown.push(source.source);}
  // One result blob has no durable chronology within its nested receipt array. Retain any failure in that source.
  const current=new Map<string,VerificationReceipt>();for(const receipt of receipts){const key=commandIdentity(receipt.command);if(!current.has(key)||receipt.exitCode!==0)current.set(key,receipt);}for(const [key,receipt] of current)latest.set(key,receipt);
 }
 if(unresolved.length)unknown.push(...unresolved.map(f=>f.source));
 const outstanding=[...unresolved,...[...latest.values()].filter(r=>r.exitCode!==0)];
 return {checks:[...new Map(outstanding.map(r=>[commandIdentity(r.command),r])).values()],unknown:[...new Set(unknown)]};
}
export function recordVerification(store:Store,id:string,value:unknown,source:string){const existing=new Set(storedVerification(store,id).map(f=>canonical(f)));for(const failure of verificationFailures(value,source)){const key=canonical(failure);if(!existing.has(key)){store.event(id,'VerificationFailed',failure);existing.add(key);}}}
export function storedVerification(store:Store,id:string):VerificationFailure[]{return (store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='VerificationFailed' ORDER BY seq").all(id) as {payload:string}[]).map(row=>JSON.parse(row.payload));}
