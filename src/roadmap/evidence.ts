import type {Evidence,Milestone} from './types';
import {commandIdentity} from '../storage/verification';
const failed=(e:Evidence)=>['verification_failed','run_failed','run_stopped'].includes(e.kind);
const outcome=(e:Evidence)=>['run_succeeded','run_failed','run_stopped'].includes(e.kind);
/** Fold current failures without discarding the chronological audit trail. */
export function currentFailures(m:Pick<Milestone,'evidence'>):Evidence[]{
 let failures:Evidence[]=[];
 for(const evidence of m.evidence){
  if(evidence.verifiedRevision!==undefined){failures=[];continue;}
  if(outcome(evidence))failures=failures.filter(old=>!(evidence.runId&&old.runId===evidence.runId)&&!(outcome(old)&&!old.checks?.length));
  const resolved=new Set([...(evidence.checks??[]).filter(c=>c.exitCode===0).map(c=>commandIdentity(c.command)),...(evidence.kind==='verification_passed'?evidence.retires??[]:[]).map(c=>commandIdentity(c.command))]);
  failures=failures.flatMap(old=>{if(!old.checks?.length)return [old];const checks=old.checks.filter(c=>!resolved.has(commandIdentity(c.command)));return checks.length?[{...old,checks}]:[];});
  if(failed(evidence)){const checks=evidence.checks?.filter(c=>c.exitCode!==0);if(!evidence.checks?.length)failures.push(evidence);else if(checks?.length)failures.push({...evidence,checks});}
 }
 return failures;
}
export const unresolvedFailure=(m:Pick<Milestone,'evidence'>)=>currentFailures(m).length>0;
