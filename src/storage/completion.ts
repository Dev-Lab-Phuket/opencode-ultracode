import {canonical} from '../contracts/json';
import {field} from './digests';
import {commandIdentity,type VerificationFailure} from './verification';
/** Default character budget for the workflow result JSON inside a completion report. */
export const COMPLETION_RESULT_CHARS=8000;
export const COMPLETION_RESULT_MIN=1000,COMPLETION_RESULT_MAX=1048576;
const FAILURES_SHOWN=8,EXCERPT_CHARS=500;
export function completionResultChars(value:unknown):number{
 if(value===undefined)return COMPLETION_RESULT_CHARS;
 if(!Number.isSafeInteger(value)||(value as number)<COMPLETION_RESULT_MIN||(value as number)>COMPLETION_RESULT_MAX)throw Error('COMPLETION_RESULT_CHARS: integer from '+COMPLETION_RESULT_MIN+' to '+COMPLETION_RESULT_MAX);
 return value as number;
}
export const PROMPT_WARNING_CHARS=20000,PROMPT_WARNING_MAX=10_000_000;
/** 0 disables the notice. */
export function promptWarningChars(value:unknown):number{
 if(value===undefined)return PROMPT_WARNING_CHARS;
 if(!Number.isSafeInteger(value)||(value as number)<0||(value as number)>PROMPT_WARNING_MAX)throw Error('PROMPT_WARNING_CHARS: integer from 0 to '+PROMPT_WARNING_MAX);
 return value as number;
}
/** Agents re-read their prompt every turn: name oversized prompts so the lead moves shared context into a brief file. */
export function promptNotice(prompts:{label:string;chars:number}[],threshold:number):string{
 if(!threshold)return '';
 const large=prompts.filter(p=>p.chars>threshold).sort((a,b)=>b.chars-a.chars);if(!large.length)return '';
 const named=large.slice(0,5).map(p=>field(p.label,80)+' ('+p.chars+')').join(', ')+(large.length>5?' and '+(large.length-5)+' more':'');
 return '## Large agent prompts\n'+large.length+' of '+prompts.length+' agent prompts exceeded '+threshold+' characters: '+named+'. Each agent re-reads its prompt on every turn. In the next workflow, put context shared by several agents (contract, baseline, rules, earlier notes) in one brief file and pass its path instead.\n\n';
}
/** The latest receipt per command, newest last; inspect keeps every journaled receipt. */
export function failingChecks(failures:VerificationFailure[]):string{
 if(!failures.length)return '';
 const latest=new Map<string,VerificationFailure>();
 for(const failure of failures){const key=commandIdentity(failure.command);latest.delete(key);latest.set(key,failure);}
 const shown=[...latest.values()].slice(-FAILURES_SHOWN),omitted=failures.length-shown.length;
 const lines=shown.map(f=>JSON.stringify({command:field(f.command,300),exitCode:f.exitCode,outputExcerpt:field(f.outputExcerpt,EXCERPT_CHARS),source:f.source}));
 return '## Failing checks\n'+lines.join('\n')+'\n'+(omitted?omitted+' older or repeated receipts omitted; inspect verificationFailures lists all of them.\n':'')+'\n';
}
function shrink(value:unknown,chars:number,items:number):unknown{
 if(typeof value==='string')return value.length>chars?value.slice(0,chars)+' [+'+(value.length-chars)+' chars]':value;
 if(Array.isArray(value)){const kept=value.slice(0,items).map(v=>shrink(v,chars,items));if(value.length>items)kept.push('[+'+(value.length-items)+' items]');return kept;}
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,shrink(v,chars,items)]));
 return value;
}
/** Valid JSON within the limit where possible: long strings and arrays shrink before a plain cut. */
export function resultPreview(value:unknown,limit=COMPLETION_RESULT_CHARS):{text:string;truncated:boolean;total:number}{
 const full=canonical(value);if(full.length<=limit)return {text:full,truncated:false,total:full.length};
 for(const [chars,items] of [[2000,50],[600,20],[200,10],[80,5]] as const){const text=canonical(shrink(value,chars,items));if(text.length<=limit)return {text,truncated:true,total:full.length};}
 return {text:full.slice(0,limit),truncated:true,total:full.length};
}
