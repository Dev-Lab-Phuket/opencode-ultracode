/** Roadmap verification receipts: normalize common agent shapes and explain rejections precisely. */
export const VERIFICATION_FORMAT='{summary:string, acceptance:string[] (the exact criteria text), checks:[{command:string, exitCode:integer}], retires?:[{command:string, reason:string}]}';
const describe=(value:unknown)=>value===null?'null':Array.isArray(value)?'array':typeof value==='object'?'object with keys '+(Object.keys(value as object).join(',')||'none'):typeof value;
function shape(path:string,problem:string):never{throw Error('ROADMAP_VERIFICATION_SHAPE: '+path+' '+problem+'. Expected '+VERIFICATION_FORMAT);}
const record=(value:unknown)=>!!value&&typeof value==='object'&&!Array.isArray(value);
/** Acceptance items may be criterion strings or {criterion|text, passed?} objects. A reported failure never counts as coverage. */
export function normalizeAcceptance(list:unknown,path:string,allowFailed:boolean):unknown{
 if(!Array.isArray(list))return list;
 return list.map((item,i)=>{
  if(typeof item==='string')return item;
  if(!record(item))shape(path+'['+i+']','must be a string; got '+describe(item));
  const v=item as Record<string,unknown>,criterion=typeof v.criterion==='string'?v.criterion:typeof v.text==='string'?v.text:undefined;
  if(criterion===undefined)shape(path+'['+i+']','must be a string or {criterion:string}; got '+describe(item));
  if(v.passed===false&&!allowFailed)shape(path+'['+i+']','reports passed:false for "'+criterion.slice(0,200)+'", so it cannot verify the milestone');
  return criterion;
 });
}
/** Shape problems the roadmap will reject, found before the completion text is written, so the lead learns why. */
export function envelopeProblem(value:unknown,expected?:string[]):string|undefined{
 if(!record(value))return 'roadmapVerification must be an object; got '+describe(value)+'. Expected '+VERIFICATION_FORMAT;
 const v=value as Record<string,unknown>;
 const unknown=Object.keys(v).filter(k=>!['roadmapId','milestoneId','scopeKey','branch','commit','summary','acceptance','checks','retires'].includes(k));
 if(unknown.length)return 'ROADMAP_FIELD: unknown field '+unknown.join(', ')+'. Expected '+VERIFICATION_FORMAT;
 try{
  if(typeof v.summary!=='string'||!v.summary.trim())shape('roadmapVerification.summary','must be a non-empty string; got '+describe(v.summary));
  if(!Array.isArray(v.acceptance)||!v.acceptance.length)shape('roadmapVerification.acceptance','must be a non-empty array of the exact criteria text; got '+describe(v.acceptance));
  const acceptance=normalizeAcceptance(v.acceptance,'roadmapVerification.acceptance',false) as unknown[];acceptance.forEach((a,i)=>{if(typeof a!=='string'||!a.trim()||a.length>4096)shape('roadmapVerification.acceptance['+i+']','must be a non-empty string of at most 4096 characters');});
  if(expected?.length){const given=new Set((acceptance as string[]).map(a=>a.trim())),missing=expected.filter(a=>!given.has(a)),extra=[...given].filter(a=>!expected.includes(a));
   if(missing.length||extra.length)return 'ROADMAP_ACCEPTANCE_COVERAGE_REQUIRED: acceptance must list exactly the milestone criteria text.'+(missing.length?' Missing: '+missing.map(a=>JSON.stringify(a.slice(0,160))).join(', ')+'.':'')+(extra.length?' Not milestone criteria: '+extra.map(a=>JSON.stringify(a.slice(0,160))).join(', ')+'.':'');}
  if(!Array.isArray(v.checks)||!v.checks.length)shape('roadmapVerification.checks','must be a non-empty array of {command,exitCode}; got '+describe(v.checks));
  const failed=failedChecksCause(normalizeChecks(v.checks,'roadmapVerification.checks'));if(failed)return failed;
 }catch(error){return String(error instanceof Error?error.message:error);}
 return undefined;
}
/** Names the nonzero check receipts that keep a milestone unverified; the same text at checkpoint and completion lets notices deduplicate. */
export function failedChecksCause(checks:unknown):string|undefined{
 if(!Array.isArray(checks))return undefined;
 const failed=checks.filter(c=>record(c)&&(c as {exitCode?:unknown}).exitCode!==0) as {command?:unknown;exitCode?:unknown}[];if(!failed.length)return undefined;
 return 'ROADMAP_COMPLETION_FAILED_CHECKS: '+failed.slice(0,5).map(c=>JSON.stringify(String(c.command).slice(0,160))+' exited '+String(c.exitCode)).join('; ')+(failed.length>5?'; and '+(failed.length-5)+' more':'')+'. The failing receipts are recorded and the milestone is unstable until these commands pass.';
}
/** Checks keep only command and exitCode; extra receipt fields such as outputExcerpt are ignored. */
export function normalizeChecks(list:unknown,path:string):unknown{
 if(!Array.isArray(list))return list;
 return list.map((item,i)=>{
  if(!record(item))shape(path+'['+i+']','must be {command,exitCode}; got '+describe(item));
  const v=item as Record<string,unknown>;
  if(typeof v.command!=='string'||!v.command.trim())shape(path+'['+i+'].command','must be a non-empty string; got '+describe(v.command));
  if(!Number.isSafeInteger(v.exitCode))shape(path+'['+i+'].exitCode','must be an integer; got '+describe(v.exitCode));
  return {command:v.command,exitCode:v.exitCode};
 });
}
