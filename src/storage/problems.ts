import type {Store} from './store';
import {field} from './digests';
/** Agents in unattended runs cannot ask questions; this is how they say the task or environment is broken.
 * Not named ultracode_*: workflow agents are universally denied every Ultracode tool. */
export const PROBLEM_TOOL='report_problem';
export const PROBLEM_KINDS=['environment','credentials','tool','instructions','other'] as const;
export const PROBLEM_INSTRUCTION='If your task or environment is broken in a way you cannot fix (a missing file or command, a credential that does not work, a tool that fails without an error, or instructions that contradict the code or each other), call '+PROBLEM_TOOL+' once with a short report, then continue with whatever part of the task you can still do. The lead reads every report. Do not use it for ordinary task results or progress.';
const MAX_PER_RUN=50,SUMMARY_CHARS=500,DETAIL_CHARS=2000;
export function problemReportsOption(value:unknown):boolean{if(value!==undefined&&typeof value!=='boolean')throw Error('PROBLEM_REPORTS_BOOLEAN');return value!==false;}
export interface ProblemReport {kind:string;summary:string;detail?:string;source:string}
export const problemInput={type:'object' as const,properties:{kind:{type:'string' as const,enum:[...PROBLEM_KINDS]},summary:{type:'string' as const,description:'One or two sentences: what is broken and what it blocks.'},detail:{type:'string' as const,description:'Optional evidence: the command, path or error text.'}},required:['kind','summary'],additionalProperties:false};
/** Journal one report for the owned agent session; returns the text shown to the agent. */
export function recordProblem(store:Store,sessionID:string,input:unknown):string{
 const owner=store.db.query('SELECT run_id FROM owned_sessions WHERE session_id=?').get(sessionID) as {run_id:string}|null;
 if(!owner)throw Error('PROBLEM_REPORT_UNOWNED: only workflow agents can report problems');
 const value=(input&&typeof input==='object'?input:{}) as Record<string,unknown>;
 if(!PROBLEM_KINDS.includes(value.kind as never)||typeof value.summary!=='string'||!value.summary.trim())throw Error('PROBLEM_REPORT_INVALID: kind and summary are required');
 const call=store.db.query('SELECT ordinal FROM attempts WHERE session_id=? ORDER BY native_start_seq DESC LIMIT 1').get(sessionID) as {ordinal:number}|null;
 const report:ProblemReport={kind:String(value.kind),summary:String(value.summary).trim().slice(0,SUMMARY_CHARS),...(typeof value.detail==='string'&&value.detail.trim()?{detail:value.detail.trim().slice(0,DETAIL_CHARS)}:{}),source:call?'agent-'+call.ordinal:'agent'};
 let stored=false;store.transaction(()=>{if(storedProblems(store,owner.run_id).length<MAX_PER_RUN){store.event(owner.run_id,'ProblemReported',report);stored=true;}});
 return stored?'Problem recorded for the lead. Continue with what you can still do.':'This run already has '+MAX_PER_RUN+' problem reports; this one was not recorded. Continue with what you can still do.';
}
export function storedProblems(store:Store,id:string):ProblemReport[]{return (store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='ProblemReported' ORDER BY seq").all(id) as {payload:string}[]).map(row=>JSON.parse(row.payload));}
const SHOWN=8;
/** Completion section; inspect lists every report. */
export function problemNotice(problems:ProblemReport[]):string{
 if(!problems.length)return '';
 const shown=problems.slice(0,SHOWN).map(p=>'- '+field(p.source,40)+' ('+field(p.kind,20)+'): '+field(p.summary,SUMMARY_CHARS)+(p.detail?' Detail: '+field(p.detail,300):''));
 return '## Problems reported by agents\n'+shown.join('\n')+'\n'+(problems.length>SHOWN?(problems.length-SHOWN)+' more; inspect problemReports lists all of them.\n':'')+'These describe the task or environment, not results. Fix what you can (setup, credentials, brief) before retrying.\n\n';
}
