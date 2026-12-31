import type {Context} from '@opencode/plugin/promise/plugin';import type {OpenCodeAdapter} from '../host/adapter';import type {DurableAdapter,Prepared} from '../supervisor/controller';import type {Attempt} from '../runtime/runner';import type {Outcome} from '../contracts/v1';
import {nativeHistoryFailure} from '../host/transcript';
/** Restore only fully verified native permission waits. No new prompt/session. */
export function controlAdapter(ctx:Context,native:OpenCodeAdapter):DurableAdapter&Pick<OpenCodeAdapter,'inspect'|'stopLeftovers'>&{suspend():void;dispose():Promise<void>}{
 function observed(p:Prepared):Attempt{
  let stopped=false;let terminal:Outcome|undefined;
  const result=(async():Promise<Outcome>=>{for(let i=0;i<2400&&!stopped;i++){try{const current=await native.inspect(p);if(current.value)return current.value;}catch(error){return nativeHistoryFailure(error)??{ok:false,error:{code:'RESTORE_UNKNOWN',message:String(error),retryable:false,outcomeCertainty:'unknown'},usage:null};}await Bun.sleep(50);}return terminal??{ok:false,error:{code:'RESTORE_UNKNOWN',message:'Settlement unconfirmed',retryable:false,outcomeCertainty:'unknown'},usage:null};})();
  return {result,async interrupt(){const answer=await native.interruptPrepared(p);if(answer==='confirmed')terminal=await native.inspect(p).then(current=>current.value,error=>{const value=nativeHistoryFailure(error);if(value)return value;throw error;});stopped=true;return answer;}};
 }
 // Same-session limit continuations retain the native repair/schedule authority checks.
 const continueLimit=(p:Prepared,entry:{id:string;text:string})=>native.continueLimit(p,entry);
 return {continueLimit,interruptPrepared:p=>native.interruptPrepared(p),releaseTranscript:id=>native.releaseTranscript(id),suspend:()=>native.suspend(),stopLeftovers:()=>native.stopLeftovers(),create:(p,signal)=>native.create(p,signal),inspect:p=>native.inspect(p),async reconcile(p){
  const reconciled=await native.reconcile(p);if(reconciled.status!=='unknown')return reconciled;
  let inspection:Awaited<ReturnType<OpenCodeAdapter['inspect']>>;try{inspection=await native.inspect(p);}catch(error){const value=nativeHistoryFailure(error);return value?{status:'failed',value}:{status:'unknown'};}
  if(!inspection.session.outcome&&inspection.permissions.length>0)return {status:'running',attempt:observed(p)};
  if(inspection.activity.some(t=>t.type==='tool'&&!['completed','error'].includes(t.state.status))){const answer=await native.interruptPrepared(p);
   if(answer==='confirmed')try{const terminal=await native.inspect(p);if(terminal.value)return {status:terminal.value.ok?'completed':'failed',value:terminal.value};}catch(error){const value=nativeHistoryFailure(error);if(value)return {status:'failed',value};throw error;}
   throw Error('NATIVE_PERMISSION_LOST_SERVER_RESTART: original attempt settlement unknown; interruption requested; no replay or replacement authorized');}
  return {status:'unknown'};
 },dispose:()=>native.close()};
}
