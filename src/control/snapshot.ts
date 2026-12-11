import type {Context} from '@opencode/plugin/promise/plugin';
import {archivedRun} from '../storage/archives';
import {phaseTree} from './phase-tree';
import {RECENT_MS,sidebarRuns,type Run} from '../tui/model';
import {inspectionExpiredAt} from '../storage/retention-store';
import {git} from '../workspaces/git';
import {basename} from 'node:path';
import {isolations} from '../workspaces/agent-isolation';
import {terminalRunStates as terminal,type ControlService} from './service';
import {attemptInspection} from './inspection';
import {nativeUsage} from '../agents/usage';
import {displayState,launchPresentation} from './display';
import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import type {Store,BlobRef} from '../storage/store';
/** view:"sidebar" returns only the runs the sidebar shows (the TUI's sidebarRuns rule), keeping responses small. */
export interface SnapshotInput {sessionID?:string;scope?:'session'|'all';view?:'sidebar'|'full'}
interface ToolSummary {tool:string;state:string;title?:string}
const short=(value:unknown)=>typeof value==='string'&&value.trim()?value.trim().slice(0,240):undefined;
export function snapshotTools(parts:unknown[]):ToolSummary[]{
 return parts.flatMap(raw=>{const part=raw as {name?:string;tool?:string;title?:string;state?:{status?:string;title?:string;metadata?:{title?:string;toolCalls?:unknown[]}};metadata?:{toolCalls?:unknown[]}};
  const tool=part.name??part.tool??'Unknown',state=part.state?.status??'unknown',title=short(part.state?.title??part.title??part.state?.metadata?.title);
  const inner=tool==='execute'?(part.state?.metadata?.toolCalls??part.metadata?.toolCalls):undefined;
  if(inner?.length)return inner.map(raw=>{const call=raw as {tool?:string;name?:string;title?:string;status?:string;state?:{status?:string;title?:string}};return {tool:short(call.tool??call.name)??'execute',state:call.state?.status??call.status??state,...(short(call.state?.title??call.title)?{title:short(call.state?.title??call.title)}:{})};});
  return [{tool,state,...(title?{title}:{})}];
 });
}
const active=new Set(['running','pausing','recovering','stopping','awaiting_approval','prepared','awaiting_work']);
const running=new Set(['dispatching','running','recovering','pausing','stopping']);
const failed=new Set(['failed','error','cancelled','stopped','unknown']);
// A settled call (result stored) never changes, so its view is derived once instead of re-reading every
// native transcript on each refresh. Only fully read views are cached; live agents are always read fresh.
const settledViews=new Map<string,{agent:Record<string,unknown>;ok:boolean|undefined}>();
const SETTLED_VIEWS_MAX=5000;
// Live agents change constantly, but re-reading every transcript on each poll from every open tab is costly.
// A short reuse window bounds that work; superseded attempts never change and are read once.
const liveViews=new Map<string,{at:number;agent:Record<string,unknown>;ok:boolean|undefined}>();
const attemptViews=new Map<string,{tools:ToolSummary[];usage:unknown}>();
let liveTtlMs=2000;
const COMPLETION_BYTES_MAX=64*1024*1024;
let completionBytesMax=COMPLETION_BYTES_MAX;
type Completion={result:unknown;resultText:string;bytes:number};
let completions=new WeakMap<Store,{entries:Map<string,Completion>;bytes:number;generation:number}>();
/** Test seam: reset completion reuse and override cache bounds or the live reuse window. */
export function configureSnapshotCache(options:{liveTtlMs?:number;completionBytesMax?:number}){terminalViews.clear();if(options.liveTtlMs!==undefined)liveTtlMs=options.liveTtlMs;if(options.completionBytesMax!==undefined)completionBytesMax=options.completionBytesMax;liveViews.clear();completions=new WeakMap();}
async function completionView(store:Store,ref:BlobRef){
 let cache=completions.get(store);if(!cache||cache.generation!==store.retentionGeneration){cache={entries:new Map(),bytes:0,generation:store.retentionGeneration};completions.set(store,cache);}
 const key=ref.hash+':'+ref.bytes;let value=cache.entries.get(key);
 if(value){
  // Artifacts are immutable and retained by pruning. Still reject removal, replacement by a
  // symlink or changed size rather than masking unavailable history with a cached payload.
  try{const info=await lstat(join(store.root,'artifacts',ref.hash));if(!info.isFile()||info.size!==ref.bytes)throw Error('size');}catch{if(cache.entries.get(key)===value){cache.entries.delete(key);cache.bytes-=value.bytes;}throw Error('HISTORY_CORRUPT');}
  if(cache.entries.get(key)===value){cache.entries.delete(key);cache.entries.set(key,value);}
 }else{
  const result=await store.readArtifact(ref),resultText=JSON.stringify(result,null,2);
  // Budget both serialized representations at two bytes per UTF-8 byte, plus entry overhead.
  // Oversized completions are still delivered in full, but never retained.
  value={result,resultText,bytes:2*(ref.bytes+Buffer.byteLength(resultText))+key.length*2+256};
  if(value.bytes<=completionBytesMax){const prior=cache.entries.get(key);if(prior){cache.entries.delete(key);cache.bytes-=prior.bytes;}while(cache.bytes+value.bytes>completionBytesMax&&cache.entries.size){const oldest=cache.entries.keys().next().value!;cache.bytes-=cache.entries.get(oldest)!.bytes;cache.entries.delete(oldest);}cache.entries.set(key,value);cache.bytes+=value.bytes;}
 }
 // Only this private copy is shared; callers retain ordinary, independently mutable JSON results.
 return {result:structuredClone(value.result),resultText:value.resultText};
}
const remember=<V>(map:Map<string,V>,key:string,value:V)=>{if(map.size>=SETTLED_VIEWS_MAX)map.delete(map.keys().next().value!);map.set(key,value);};
const branches=new Map<string,{at:number;value:string|null}>();
// Whole views of settled attempts, keyed by store and physical run and validated by a change stamp.
// A view with unreadable child sessions (deleted, or host briefly unavailable) is reused only for INCOMPLETE_VIEW_MS.
const terminalViews=new Map<string,{stamp:string;view:Record<string,unknown>;expiresAt:number}>();
const TERMINAL_VIEWS_MAX=2000,INCOMPLETE_VIEW_MS=60000;
async function currentBranch(workspace:string){const hit=branches.get(workspace);if(hit&&Date.now()-hit.at<5000)return hit.value;let value:string|null=null;try{value=await git(workspace,'branch','--show-current')||null;}catch{}branches.set(workspace,{at:Date.now(),value});return value;}
// Reads the journal directly: after a plugin reload the shared service instance may predate this module.
function previousAttempts(service:ControlService,physicalId:string){const current=service.store.db.query('SELECT run_id,revision FROM proposal_revisions WHERE proposal_id=?').get(physicalId) as {run_id:string;revision:number}|null;if(!current)return [];return (service.store.db.query('SELECT proposal_id FROM proposal_revisions WHERE run_id=? AND revision<? ORDER BY revision').all(current.run_id,current.revision) as {proposal_id:string}[]).map(r=>r.proposal_id);}
const invalidationRegistered=new WeakSet<Store>();
export async function viewSnapshot(ctx:Context,service:ControlService,input:string|SnapshotInput){
 const store=service.store;if(!invalidationRegistered.has(store)){invalidationRegistered.add(store);store.retentionInvalidators.add(()=>{completions.delete(store);for(const cache of [settledViews,liveViews,attemptViews,terminalViews])for(const key of cache.keys())if(key.startsWith(store.root+':'))cache.delete(key);});}
 return store.withRetentionRead(()=>viewSnapshotDetails(ctx,service,input));
}
async function viewSnapshotDetails(ctx:Context,service:ControlService,input:string|SnapshotInput){
 const options=typeof input==='string'?{sessionID:input}:input,scope=options.scope??'session';
 if(scope!=='session'&&scope!=='all')throw Error('SNAPSHOT_SCOPE');if(options.view!==undefined&&options.view!=='sidebar'&&options.view!=='full')throw Error('SNAPSHOT_VIEW');
 let root=options.sessionID;
 if(scope==='session'){if(!root)throw Error('SESSION_ID_REQUIRED');const seen=new Set<string>();while(true){if(seen.has(root))throw Error('SESSION_FAMILY_CYCLE');seen.add(root);const session=await ctx.session.get({sessionID:root});if(!session.parentID)break;root=session.parentID;}}
 const now=Date.now(),sidebar=options.view==='sidebar';
 // Run headers come from the covering index: a snapshot is never loaded or parsed to filter or present runs.
 const candidates=service.runs().map(run=>{const times=service.store.db.query('SELECT created_at,updated_at,seq FROM view_times WHERE run_id=?').get(run.physicalId) as {created_at:number;updated_at:number;seq:number}|null;return {run,row:{state:run.state},snapshot:{origin:String(run.origin),workspace:String(run.workspace)},createdAt:times?.created_at??0,updatedAt:times?.updated_at??0};})
  .filter(item=>!service.isDismissed(item.run.id))
  .filter(item=>scope==='session'?(item.snapshot.origin===options.sessionID||item.snapshot.origin===root):(active.has(item.row.state)||(terminal.has(item.row.state)&&item.updatedAt>=now-600000)))
  .sort((a,b)=>b.createdAt-a.createdAt);
 // The sidebar never shows a settled run older than RECENT_MS whose session started another workflow after it
 // settled, whatever its outcome. Skip building those: after a restart the view cache is empty, and a long-lived
 // lead can own hundreds of runs whose views would each re-read native transcripts.
 const shown=sidebar?candidates.filter(item=>!(terminal.has(item.row.state)&&now-item.updatedAt>=RECENT_MS&&candidates.some(other=>other!==item&&other.snapshot.origin===item.snapshot.origin&&other.createdAt>item.updatedAt))):candidates;
 const runs=[];
 const titles=new Map<string,Promise<string|null>>();
 const originTitle=(origin:string)=>{let found=titles.get(origin);if(!found){found=ctx.session.get({sessionID:origin}).then(s=>s.title??null,()=>null);titles.set(origin,found);}return found;};
 for(const {run,row,snapshot,createdAt,updatedAt} of shown){
  // A settled attempt changes only through journal events, a final view-time update or retention, so its
  // view is reused until one of those moves. Every open tab polls, and a session can own hundreds of runs.
  const settledKey=service.store.root+':'+run.physicalId,settledStamp=run.seq+':'+updatedAt+':'+service.store.retentionGeneration+':'+(inspectionExpiredAt(service.store,run.physicalId)??'');
  const reusable=terminal.has(row.state)?terminalViews.get(settledKey):undefined;
  // Inspection warnings live in service memory, outside the stamp, so a run that has one is always rebuilt.
  if(reusable?.stamp===settledStamp&&reusable.expiresAt>now&&!service.inspectionWarning?.(run.physicalId)){terminalViews.delete(settledKey);terminalViews.set(settledKey,reusable);const delivery=service.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(run.physicalId) as {blob:string;bytes:number}|null;
   // Results are not retained here: the bounded completion cache owns them. Isolation cleanup can finish
   // after settlement, so worktree state, origin title and branch are always read fresh.
   runs.push({...structuredClone(reusable.view),isolations:isolations(service.store,run.physicalId),originTitle:await originTitle(snapshot.origin),branch:await currentBranch(snapshot.workspace),...(delivery?await completionView(service.store,{hash:delivery.blob,bytes:delivery.bytes}):{})} as never);continue;}
  let viewComplete=true;
  const models=()=>{const value=(service.store.db.query("SELECT json_extract(snapshot,'$.models') AS models FROM runs WHERE id=?").get(run.physicalId) as {models:string|null}|null)?.models;try{return value?JSON.parse(value) as Record<string,string>:{};}catch{return {};}};
  const archive=archivedRun(service.store,run.physicalId);
  if(archive){runs.push({id:run.id,title:archive.title,state:archive.state,admissionState:null,queueReason:null,displayState:archive.agents.failed&&archive.state==='succeeded'?'failed':archive.state,createdAt,updatedAt,workspace:archive.workspace,worktree:basename(archive.workspace),branch:null,originSessionID:archive.origin,originTitle:null,progress:{agentsTotal:archive.agents.total,agentsDone:archive.agents.succeeded,agentsRunning:0,agentsFailed:archive.agents.failed},agents:[],phases:[],logs:[],isolations:[],archive,archivedAt:archive.archivedAt,replayAvailable:false,detailsUnavailable:'HISTORY_EXPIRED',...(archive.summary?{error:archive.summary}:{}),result:archive,resultText:'Archived workflow. Detailed history expired; replay is unavailable.',retryCount:archive.retryCount,restartCount:archive.restartCount});continue;}
  const title0=await originTitle(snapshot.origin);
  const branch=await currentBranch(snapshot.workspace);const worktree=basename(snapshot.workspace);
  const calls=service.store.calls(run.physicalId);
  const outcomes=new Map<string,boolean>();
  const previousRuns=previousAttempts(service,run.physicalId);
  const replayed=new Set((service.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='CallReplayed'").all(run.physicalId) as {payload:string}[]).map(e=>Number(JSON.parse(e.payload).ordinal)));
  // Earlier attempts of the same workflow that did not succeed at this agent, shown before its current attempts.
  const priorFailures=async(call:{ordinal:number;op_hash:string;spec:string})=>{if(replayed.has(call.ordinal))return [];const label=JSON.parse(call.spec).label;const found=[];for(const previous of previousRuns){const prior=service.store.call(previous,call.ordinal);if(!prior||(prior.op_hash!==call.op_hash&&JSON.parse(prior.spec).label!==label))continue;let error:{code:string;message:string}|undefined;if(prior.blob){try{const result=await service.store.readArtifact({hash:prior.blob,bytes:prior.bytes!}) as {ok:boolean;error?:{code:string;message:string}};if(result.ok)continue;if(result.error)error={code:result.error.code,message:result.error.message};}catch{}}else if(!failed.has(prior.state))continue;found.push({attemptId:prior.attempt_id,sessionID:prior.session_id,state:'failed',tools:[] as ToolSummary[],toolsTotal:0,usage:null,previousRun:true,...(error?{error}:{})});}return found;};
  const agents=await Promise.all(calls.map(async call=>{
   const expiredAt=inspectionExpiredAt(service.store,run.physicalId);
   const cacheKey=service.store.root+':'+service.store.assertOwner().token+':'+run.physicalId+':'+call.ordinal+':'+call.attempt_id+':'+(call.blob??'')+':'+expiredAt;
   if(call.blob){const hit=settledViews.get(cacheKey);if(hit){outcomes.set('agent-'+call.ordinal,hit.ok as boolean);return {...hit.agent} as never;}}
   else{const hit=liveViews.get(cacheKey+':'+call.state);if(hit&&Date.now()-hit.at<liveTtlMs){if(hit.ok!==undefined)outcomes.set('agent-'+call.ordinal,hit.ok);return {...hit.agent} as never;}}
   let complete=true;
   const spec=JSON.parse(call.spec);const records=service.store.db.query('SELECT id,session_id,state FROM attempts WHERE run_id=? AND ordinal=? ORDER BY native_start_seq').all(run.physicalId,call.ordinal) as {id:string;session_id:string;state:string}[];
   let effort=spec.effort??null,resolvedModel:unknown=null,effortNote:string|null=null;try{const child=await ctx.session.get({sessionID:call.session_id});const metadata=child.metadata?.ultracode as {effort?:string;effortNote?:string;model?:unknown}|undefined;effort=metadata?.effort??effort;resolvedModel=child.model??metadata?.model??null;effortNote=metadata?.effortNote??null;}catch{complete=false;}
   if(!effortNote)effortNote=attemptInspection(service.store,run.physicalId,call.attempt_id)?.effortNote??null;
   let current:string|null=null;let startedAt:number|null=null,endedAt:number|null=null;let providerRetry:{at:number;attempt:number;reason:string}|null=null;
   const attempts=await Promise.all(records.map(async attempt=>{
    const observed=attemptInspection(service.store,run.physicalId,attempt.id);let tools:ToolSummary[]=observed?.tools.map(t=>({tool:t.name,state:t.state,...('title' in t?{title:short(t.title)}:{})}))??[];let usage=observed?.usage??null;
    const attemptKey=cacheKey+':'+attempt.id;
    const superseded=attempt.id!==call.attempt_id,memo=superseded?attemptViews.get(attemptKey):undefined;
    if(inspectionExpiredAt(service.store,run.physicalId)!==null){tools=[];}
    else if(memo){tools=memo.tools;usage=memo.usage as typeof usage;}
    else try{const messages=await ctx.session.context({sessionID:attempt.session_id});if(attempt.id===call.attempt_id){const last=messages.at(-1) as {type?:string;time?:{completed?:number};retry?:{at?:unknown;attempt?:unknown;error?:{message?:unknown}}}|undefined;if(last?.type==='assistant'&&!last.time?.completed&&typeof last.retry?.at==='number')providerRetry={at:last.retry.at,attempt:Number(last.retry.attempt)||0,reason:String(last.retry.error?.message??'provider retry').slice(0,200)};const times=messages.filter(m=>m.type==='assistant').map(m=>m.time).filter(Boolean);startedAt=times.length?Math.min(...times.map(t=>t.created)):null;const end=times.map(t=>t.completed).filter((v):v is number=>typeof v==='number');endedAt=(await ctx.session.get({sessionID:attempt.session_id})).outcome&&end.length?Math.max(...end):null;}tools=snapshotTools(messages.flatMap(m=>m.type==='assistant'?m.content.filter(c=>c.type==='tool'):[]));usage=nativeUsage(messages.filter(m=>m.type==='assistant'))??usage;if(superseded)remember(attemptViews,attemptKey,{tools,usage});}catch{complete=false;}
    if(attempt.id===call.attempt_id)current=[...tools].reverse().find(t=>t.state==='running'&&t.title)?.title??[...tools].reverse().find(t=>t.state==='completed'&&t.title)?.title??null;
    let error:{code:string;message:string;output?:string}|undefined;const artifact=service.store.db.query('SELECT blob,bytes FROM attempt_results WHERE run_id=? AND attempt_id=?').get(run.physicalId,attempt.id) as {blob:string;bytes:number}|null;const ref=artifact??(attempt.id===call.attempt_id&&call.blob?{blob:call.blob,bytes:call.bytes!}:null);if(ref){try{const result=await service.store.readArtifact({hash:ref.blob,bytes:ref.bytes}) as {ok:boolean;error?:{code:string;message:string;output?:string}};if(!result.ok&&result.error)error={code:result.error.code,message:result.error.message,...(result.error.output!==undefined?{output:result.error.output.slice(0,16384)}:{})};}catch{}}
    const detailsExpiredAt=inspectionExpiredAt(service.store,run.physicalId);if(detailsExpiredAt!==null)tools=[];
    return {attemptId:attempt.id,sessionID:attempt.session_id,state:attempt.state,tools:tools.slice(-20),toolsTotal:tools.length,usage,...(detailsExpiredAt!==null?{detailsExpiredAt}:{}),...(error?{error}:{})};
   }));
   const currentAttempt=attempts.find(a=>a.attemptId===call.attempt_id);
   if(!resolvedModel)resolvedModel=attemptInspection(service.store,run.physicalId,call.attempt_id)?.model??null;
   if(!resolvedModel){const selected=spec.model??models()[spec.role];if(typeof selected==='string'&&selected.includes('/')){const slash=selected.indexOf('/');resolvedModel={providerID:selected.slice(0,slash),id:selected.slice(slash+1)};}}
   const state=call.state;if(call.blob){try{const result=await service.store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {ok:boolean};outcomes.set('agent-'+call.ordinal,result.ok);}catch{}}
   const earlier=await priorFailures(call);
   const retries=earlier.length+records.filter(a=>a.state==='stalled').length;
   if(retries)spec.label+=' (retry '+retries+')';
   attempts.unshift(...earlier);
   const agent={agentId:'agent-'+call.ordinal,label:spec.label,role:spec.role,effort,resolvedModel,effortNote,...(spec.phase?{phase:spec.phase}:{}),state,displayState:displayState(outcomes.get('agent-'+call.ordinal)===false?'failed':state,running.has(state),false),startedAt:startedAt as number|null,endedAt:endedAt as number|null,usage:currentAttempt?.usage??null,sessionID:currentAttempt?.sessionID??null,current:current as string|null,providerRetry:running.has(state)?(providerRetry as {at:number;attempt:number;reason:string}|null):null,attempts};
    if(inspectionExpiredAt(service.store,run.physicalId)!==null){agent.current=null;for(const attempt of agent.attempts){attempt.tools=[];attempt.toolsTotal=0;}}
    if(!call.blob||!complete)viewComplete=false;
    if(call.blob&&complete){if(settledViews.size>=SETTLED_VIEWS_MAX)settledViews.delete(settledViews.keys().next().value!);settledViews.set(cacheKey,{agent:{...agent},ok:outcomes.get('agent-'+call.ordinal)});}
    else if(!call.blob)remember(liveViews,cacheKey+':'+call.state,{at:Date.now(),agent:{...agent},ok:outcomes.get('agent-'+call.ordinal)});
    return agent;
  }));
  const finalExpiry=inspectionExpiredAt(service.store,run.physicalId);if(finalExpiry!==null)for(const agent of agents){agent.current=null;for(const attempt of agent.attempts){attempt.tools=[];attempt.toolsTotal=0;Object.assign(attempt,{detailsExpiredAt:finalExpiry});}}
  const events=service.store.db.query('SELECT type,payload FROM run_events WHERE run_id=? ORDER BY seq').all(run.physicalId) as {type:string;payload:string}[];
  const logs=events.filter(e=>e.type==='LogRecorded').map(e=>String(JSON.parse(e.payload).message)).slice(-20);
  const title=events.find(e=>e.type==='WorkflowTitled');const phases=phaseTree(events,agents,row.state);
  const settled=events.filter(e=>e.type==='RunSettled'||e.type==='ServiceBlocked').at(-1);const error=settled?JSON.parse(settled.payload):null;const delivery=service.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(run.physicalId) as {blob:string;bytes:number}|null;
  const completion=delivery?await completionView(service.store,{hash:delivery.blob,bytes:delivery.bytes}):undefined,admission=service.workflowAdmission?.(run.physicalId)??{admissionState:null,queueReason:null},launch=launchPresentation(service.store,run.physicalId,row.state);
  runs.push({isolations:isolations(service.store,run.physicalId),logs,id:run.id,title:title?JSON.parse(title.payload).title:'Workflow',state:row.state,...admission,displayState:admission.admissionState==='queued'?'queued' as const:displayState(row.state==='succeeded'&&agents.some(a=>a.displayState==='failed')?'failed':row.state,agents.some(a=>running.has(a.state)),!!false),...launch,createdAt,updatedAt,workspace:snapshot.workspace,worktree,branch,originSessionID:snapshot.origin,originTitle:title0,progress:{agentsTotal:agents.length,agentsDone:agents.filter(a=>outcomes.get(a.agentId)===true||(!outcomes.has(a.agentId)&&['settled','succeeded','completed'].includes(a.state))).length,agentsRunning:agents.filter(a=>running.has(a.state)).length,agentsFailed:agents.filter(a=>outcomes.get(a.agentId)===false||failed.has(a.state)).length},...(error?.error||error?.message?{error:error.error??error.message}:{}),...completion,phases,agents});
  Object.assign(runs[runs.length-1]!,{recovery:events.filter(e=>['WorkspaceChangeWarning','AttemptUncertain','ReadOnlyRerun'].includes(e.type)).map(e=>({type:e.type,...JSON.parse(e.payload)})),restartCount:service.restartCount(run.physicalId),retryCount:previousRuns.length});
  const inspectionWarning=service.inspectionWarning?.(run.physicalId);if(inspectionWarning)Object.assign(runs[runs.length-1]!,{inspectionWarning});
  const waits=(await import('../supervisor/limit-waits'));const pending=waits.pendingLimitWaits(service.store,run.physicalId);const retries=agents.map(a=>a.providerRetry).filter((v):v is {at:number;attempt:number;reason:string}=>!!v).sort((a,b)=>a.at-b.at);Object.assign(runs[runs.length-1]!,{limitWaitCount:waits.limitWaits(service.store,run.physicalId).length,limitWait:pending[0]??null,providerRetry:retries.at(-1)??null});for(const agent of agents)Object.assign(agent,{limitWait:pending.find(w=>'agent-'+w.ordinal===agent.agentId)??null});
  if(terminal.has(row.state)&&!inspectionWarning&&!pending.length){if(terminalViews.size>=TERMINAL_VIEWS_MAX)terminalViews.delete(terminalViews.keys().next().value!);const {result:_result,resultText:_text,...view}=runs[runs.length-1]! as Record<string,unknown>;terminalViews.set(settledKey,{stamp:settledStamp,view:structuredClone(view),expiresAt:viewComplete?Infinity:now+INCOMPLETE_VIEW_MS});}
 }
 return {runs:sidebar?sidebarRuns(runs as unknown as Run[],now) as unknown as typeof runs:runs};
}
