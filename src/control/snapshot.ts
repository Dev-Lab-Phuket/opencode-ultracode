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
import {readActiveTranscript} from '../host/transcript';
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
type ProviderRetry={at:number;attempt:number;reason:string};
type OutcomeSummary={ok:boolean;usage?:ReturnType<typeof nativeUsage>;error?:{code:string;message:string;output?:string}};
const outcomeViews=new Map<string,Promise<OutcomeSummary>>();
type LiveInspection={at:number;startedAt?:number;endedAt?:number;usage?:OutcomeSummary['usage'];providerRetry?:ProviderRetry|null;tools:Map<string,ToolSummary>;toolsTotal:number};
const attemptViews=new Map<string,{tools:ToolSummary[];usage:unknown}>();
const sidebarViews=new Map<string,LiveInspection>();
const toolEventStates=new Map([['session.tool.input.started','pending'],['session.tool.called','running'],['session.tool.progress','running'],['session.tool.success','completed'],['session.tool.failed','error']]);
const inspectionEvents=['session.step.started','session.execution.succeeded','session.execution.failed','session.execution.interrupted','session.usage.updated','session.retry.scheduled',...toolEventStates.keys()];
function observeInspection(store:Store,prefix:string,event:{type:string;created:number;data:unknown}){
 const data=event.data as {sessionID?:string;id?:string;assistantMessageID?:string;name?:string;metadata?:Record<string,unknown>;started?:number;tokens?:{input:number;output:number};cost?:number;attempt?:number;at?:number;error?:{message?:string}};
 if(!data.sessionID||!store.db.query('SELECT 1 FROM owned_sessions WHERE session_id=?').get(data.sessionID))return;
 const key=prefix+data.sessionID,live=sidebarViews.get(key)??{at:event.created,tools:new Map<string,ToolSummary>(),toolsTotal:0};
 if(event.type==='session.step.started'){live.startedAt??=data.started??event.created;delete live.endedAt;live.providerRetry=null;}
 else if(event.type.startsWith('session.execution.')){live.endedAt=event.created;live.providerRetry=null;}
 else if(event.type==='session.usage.updated')live.usage=nativeUsage([data]);
 else if(event.type==='session.retry.scheduled'&&typeof data.at==='number')live.providerRetry={at:data.at,attempt:data.attempt??0,reason:String(data.error?.message??'provider retry').slice(0,200)};
 else if(data.id){const id=(data.assistantMessageID??'')+':'+data.id,prior=live.tools.get(id),title=short(data.metadata?.title)??prior?.title;
  // Late updates to an evicted tool may count again; only retained IDs are deduplicated.
  if(!prior){live.toolsTotal++;if(live.tools.size>=20)live.tools.delete(live.tools.keys().next().value!);}
  live.tools.set(id,{tool:short(data.name)??prior?.tool??'Unknown',state:toolEventStates.get(event.type)!,...(title?{title}:{})});}
 live.at=Math.max(live.at,event.created);remember(sidebarViews,key,live);
}
// One background stream per project owner; each live inspection retains at most 20 tool summaries.
const inspectionStreams=new WeakSet<Store>();
function watchSidebarInspection(ctx:Context,store:Store,signal:AbortSignal){
 if(!ctx.event?.subscribe||signal.aborted||inspectionStreams.has(store))return;
 inspectionStreams.add(store);
 void (async()=>{await Bun.sleep(0);if(signal.aborted)return;const prefix=store.root+':'+store.assertOwner().token+':sidebar:';let processed=0;for await(const event of ctx.event.subscribe({signal})){
  if(signal.aborted||store.retired)return;
  if('created' in event&&inspectionEvents.includes(event.type))observeInspection(store,prefix,event);
  if(++processed%64===0)await Bun.sleep(0);
 }})().catch(()=>{/* Stored inspections remain available if the host stream closes. */}).finally(()=>inspectionStreams.delete(store));
}
function toolTitle(tools:ToolSummary[]){let completed:string|null=null;for(let i=tools.length-1;i>=0;i--){const {state,title}=tools[i]!;if(!title)continue;if(state==='running')return title;if(state==='completed')completed??=title;}return completed;}
async function mapBatches<T,V>(values:T[],width:number,fn:(value:T)=>Promise<V>){const result:V[]=[];for(let i=0;i<values.length;i+=width)result.push(...await Promise.all(values.slice(i,i+width).map(fn)));return result;}
let liveTtlMs=2000;
const COMPLETION_BYTES_MAX=64*1024*1024;
let completionBytesMax=COMPLETION_BYTES_MAX;
type Completion={result:unknown;resultText:string;bytes:number};
let completions=new WeakMap<Store,{entries:Map<string,Completion>;bytes:number;generation:number}>();
/** Test seam: reset completion reuse and override cache bounds or the live reuse window. */
export function configureSnapshotCache(options:{liveTtlMs?:number;completionBytesMax?:number}){terminalViews.clear();if(options.liveTtlMs!==undefined)liveTtlMs=options.liveTtlMs;if(options.completionBytesMax!==undefined)completionBytesMax=options.completionBytesMax;liveViews.clear();attemptViews.clear();outcomeViews.clear();completions=new WeakMap();}
async function checkArtifactFile(store:Store,ref:BlobRef){
 try{const info=await lstat(join(store.root,'artifacts',ref.hash));if(info.isFile()&&info.size===ref.bytes)return;}catch{}
 throw Error('HISTORY_CORRUPT');
}
async function completionView(store:Store,ref:BlobRef){
 let cache=completions.get(store);if(!cache||cache.generation!==store.retentionGeneration){cache={entries:new Map(),bytes:0,generation:store.retentionGeneration};completions.set(store,cache);}
 const key=ref.hash+':'+ref.bytes;let value=cache.entries.get(key);
 if(value){
  // Artifacts are immutable and retained by pruning. Still reject removal, replacement by a
  // symlink or changed size rather than masking unavailable history with a cached payload.
  try{await checkArtifactFile(store,ref);}catch(error){if(cache.entries.get(key)===value){cache.entries.delete(key);cache.bytes-=value.bytes;}throw error;}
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
const remember=<V>(map:Map<string,V>,key:string,value:V)=>{map.delete(key);if(map.size>=SETTLED_VIEWS_MAX)map.delete(map.keys().next().value!);map.set(key,value);};
async function outcomeView(store:Store,projectKey:string,ref:BlobRef){
 const key=projectKey+':'+ref.hash+':'+ref.bytes,hit=outcomeViews.get(key);
 if(hit)try{await checkArtifactFile(store,ref);return await hit;}catch(error){if(outcomeViews.get(key)===hit)outcomeViews.delete(key);throw error;}
 // Share in-flight reads, but retain only the fields snapshots display (including clipped full-view diagnostics).
 const forget=()=>{if(outcomeViews.get(key)===entry)outcomeViews.delete(key);};
 const entry=store.readArtifact(ref).then(raw=>{
  const {ok,usage,error}=raw as OutcomeSummary;
  if((error?.code?.length??0)+(error?.message?.length??0)>4096)forget();
  return {ok,usage,...(!ok&&error?{error:{code:error.code,message:error.message,output:error.output?.slice(0,16384)}}:{})};
 }).catch(error=>{forget();throw error;});
 remember(outcomeViews,key,entry);return entry;
}
const branches=new Map<string,{at:number;value:string|null}>();
// Reuse stamped journal events and settled full views; cap retained event memory across runs.
// A full view with unreadable child sessions is reused only for INCOMPLETE_VIEW_MS.
type RunEvent={type:string;payload:string};
const terminalViews=new Map<string,{stamp:string;view?:Record<string,unknown>;expiresAt:number;events?:RunEvent[];seq:number}>();
const TERMINAL_VIEWS_MAX=2000,INCOMPLETE_VIEW_MS=60000;
async function currentBranch(workspace:string){const hit=branches.get(workspace);if(hit&&Date.now()-hit.at<5000)return hit.value;let value:string|null=null;try{value=await git(workspace,'branch','--show-current')||null;}catch{}branches.set(workspace,{at:Date.now(),value});return value;}
// Reads the journal directly: after a plugin reload the shared service instance may predate this module.
function previousAttempts(service:ControlService,physicalId:string){const current=service.store.db.query('SELECT run_id,revision FROM proposal_revisions WHERE proposal_id=?').get(physicalId) as {run_id:string;revision:number}|null;if(!current)return [];return (service.store.db.query('SELECT proposal_id FROM proposal_revisions WHERE run_id=? AND revision<? ORDER BY revision').all(current.run_id,current.revision) as {proposal_id:string}[]).map(r=>r.proposal_id);}
const invalidationRegistered=new WeakSet<Store>();
export async function viewSnapshot(ctx:Context,service:ControlService,input:string|SnapshotInput,inspectionSignal?:AbortSignal){
 const store=service.store;if(!invalidationRegistered.has(store)){invalidationRegistered.add(store);store.retentionInvalidators.add(()=>{completions.delete(store);for(const cache of [settledViews,liveViews,attemptViews,sidebarViews,outcomeViews])for(const key of cache.keys())if(key.startsWith(store.root+':'))cache.delete(key);for(const key of terminalViews.keys())if(key.startsWith(store.root+':'))terminalViews.delete(key);});}
 const result=await store.withRetentionRead(()=>viewSnapshotDetails(ctx,service,input));
 if(inspectionSignal&&typeof input!=='string'&&input.view==='sidebar'&&ctx.options?.sidebarLiveInspection!==false)watchSidebarInspection(ctx,store,inspectionSignal);
 return result;
}
async function viewSnapshotDetails(ctx:Context,service:ControlService,input:string|SnapshotInput){
 const options=typeof input==='string'?{sessionID:input}:input,scope=options.scope??'session';
 if(scope!=='session'&&scope!=='all')throw Error('SNAPSHOT_SCOPE');if(options.view!==undefined&&options.view!=='sidebar'&&options.view!=='full')throw Error('SNAPSHOT_VIEW');
 let root=options.sessionID;
 const sessions=new Map<string,Promise<Awaited<ReturnType<Context['session']['get']>>>>();
 const sessionGet=(sessionID:string)=>{let found=sessions.get(sessionID);if(!found){found=ctx.session.get({sessionID});sessions.set(sessionID,found);}return found;};
 if(scope==='session'){if(!root)throw Error('SESSION_ID_REQUIRED');const seen=new Set<string>();while(true){if(seen.has(root))throw Error('SESSION_FAMILY_CYCLE');seen.add(root);const session=await sessionGet(root);if(!session.parentID)break;root=session.parentID;}}
 const now=Date.now(),sidebar=options.view==='sidebar',liveSidebar=sidebar&&ctx.options?.sidebarLiveInspection!==false;
 // Run headers come from the covering index: a snapshot is never loaded or parsed to filter or present runs.
 const candidates=service.runs().filter(run=>scope==='all'||run.origin===options.sessionID||run.origin===root)
  .map(run=>{const times=service.store.db.query('SELECT created_at,updated_at FROM view_times WHERE run_id=?').get(run.physicalId) as {created_at:number;updated_at:number}|null;return {run,row:{state:run.state},snapshot:{origin:String(run.origin),workspace:String(run.workspace)},createdAt:times?.created_at??0,updatedAt:times?.updated_at??0};})
  .filter(item=>(scope==='session'||active.has(item.row.state)||(terminal.has(item.row.state)&&item.updatedAt>=now-600000))&&!service.isDismissed(item.run.id))
  .sort((a,b)=>b.createdAt-a.createdAt);
 // The sidebar never shows a settled run older than RECENT_MS whose session started another workflow after it
 // settled, whatever its outcome. Skip those before reading their detail.
 const newest=new Map<string,number>();if(sidebar)for(const item of candidates)if(!newest.has(item.snapshot.origin))newest.set(item.snapshot.origin,item.createdAt);
 const shown=sidebar?candidates.filter(item=>!(terminal.has(item.row.state)&&now-item.updatedAt>=RECENT_MS&&newest.get(item.snapshot.origin)!>item.updatedAt)):candidates;
 const runs=[],ownerToken=service.store.assertOwner().token,projectKey=service.store.root+':'+ownerToken,livePrefix=projectKey+':sidebar:';
 const originTitle=(origin:string)=>sessionGet(origin).then(s=>s.title??null,()=>null);
 for(const {run,row,snapshot,createdAt,updatedAt} of shown){
  // A settled attempt changes only through journal events, a final view-time update or retention, so its
  // view is reused until one of those moves. Every open tab polls, and a session can own hundreds of runs.
  const expiredAt=inspectionExpiredAt(service.store,run.physicalId),settledKey=service.store.root+':'+ownerToken+':'+run.physicalId,settledStamp=run.seq+':'+updatedAt+':'+service.store.retentionGeneration+':'+(expiredAt??'');
  const reusable=terminalViews.get(settledKey);
  // Inspection warnings live in service memory, outside the stamp, so a run that has one is always rebuilt.
  if(!sidebar&&terminal.has(row.state)&&reusable?.view&&reusable.stamp===settledStamp&&reusable.expiresAt>now&&!service.inspectionWarning?.(run.physicalId)){terminalViews.delete(settledKey);terminalViews.set(settledKey,reusable);const delivery=service.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(run.physicalId) as {blob:string;bytes:number}|null;
   // Results are not retained here: the bounded completion cache owns them. Isolation cleanup can finish
   // after settlement, so worktree state, origin title and branch are always read fresh.
   runs.push({...structuredClone(reusable.view),isolations:isolations(service.store,run.physicalId),originTitle:await originTitle(snapshot.origin),branch:await currentBranch(snapshot.workspace),...(delivery?await completionView(service.store,{hash:delivery.blob,bytes:delivery.bytes}):{})} as never);continue;}
  let viewComplete=true;
  let modelMap:Record<string,string>|undefined;
  const models=()=>{if(modelMap)return modelMap;const value=(service.store.db.query("SELECT json_extract(snapshot,'$.models') AS models FROM runs WHERE id=?").get(run.physicalId) as {models:string|null}|null)?.models;try{modelMap=value?JSON.parse(value) as Record<string,string>:{};}catch{modelMap={};}return modelMap;};
  const archive=archivedRun(service.store,run.physicalId);
  if(archive){runs.push({id:run.id,title:archive.title,state:archive.state,admissionState:null,queueReason:null,displayState:archive.agents.failed&&archive.state==='succeeded'?'failed':archive.state,createdAt,updatedAt,workspace:archive.workspace,worktree:basename(archive.workspace),branch:null,originSessionID:archive.origin,originTitle:null,progress:{agentsTotal:archive.agents.total,agentsDone:archive.agents.succeeded,agentsRunning:0,agentsFailed:archive.agents.failed},agents:[],phases:[],logs:[],isolations:[],archive,archivedAt:archive.archivedAt,replayAvailable:false,detailsUnavailable:'HISTORY_EXPIRED',...(archive.summary?{error:archive.summary}:{}),result:archive,resultText:'Archived workflow. Detailed history expired; replay is unavailable.',retryCount:archive.retryCount,restartCount:archive.restartCount});continue;}
  const title0=await originTitle(snapshot.origin);
  const branch=await currentBranch(snapshot.workspace);const worktree=basename(snapshot.workspace);
  const calls=service.store.calls(run.physicalId);
  const outcomes=new Map<string,boolean>();
  const previousRuns=previousAttempts(service,run.physicalId);
  const cachedEvents=reusable?.seq===run.seq?reusable.events:undefined,events=cachedEvents??service.store.db.query("SELECT type,payload FROM (SELECT type,payload,seq FROM run_events WHERE run_id=? AND type IN ('WorkflowTitled','PhaseRecorded','RunSettled','ServiceBlocked','WorkspaceChangeWarning','AttemptUncertain','ReadOnlyRerun','CallReplayed','AutoResumed','LimitWait','LimitContinuation') UNION ALL SELECT * FROM (SELECT type,payload,seq FROM run_events WHERE run_id=? AND type='LogRecorded' ORDER BY seq DESC LIMIT 20)) ORDER BY seq").all(run.physicalId,run.physicalId) as RunEvent[];
  const replayed=new Set(previousRuns.length?events.filter(e=>e.type==='CallReplayed').map(e=>Number(JSON.parse(e.payload).ordinal)):[]);
  type AttemptRow={id:string;ordinal:number;session_id:string;state:string;blob:string|null;bytes:number|null};
  const recordsByOrdinal=new Map<number,AttemptRow[]>();
  for(const attempt of service.store.db.query('SELECT a.id,a.ordinal,a.session_id,a.state,r.blob,r.bytes FROM attempts a LEFT JOIN attempt_results r ON r.run_id=a.run_id AND r.attempt_id=a.id WHERE a.run_id=? ORDER BY a.native_start_seq').all(run.physicalId) as AttemptRow[]){let records=recordsByOrdinal.get(attempt.ordinal);if(!records){records=[];recordsByOrdinal.set(attempt.ordinal,records);}records.push(attempt);}
  // Earlier attempts of the same workflow that did not succeed at this agent, shown before its current attempts.
  const priorFailures=async(call:{ordinal:number;op_hash:string;spec:string})=>{if(replayed.has(call.ordinal))return [];const label=JSON.parse(call.spec).label;const found=[];for(const previous of previousRuns){const prior=service.store.call(previous,call.ordinal);if(!prior||(prior.op_hash!==call.op_hash&&JSON.parse(prior.spec).label!==label))continue;let error:{code:string;message:string}|undefined;if(prior.blob){try{const result=await service.store.readArtifact({hash:prior.blob,bytes:prior.bytes!}) as OutcomeSummary;if(result.ok)continue;if(result.error)error={code:result.error.code,message:result.error.message};}catch{}}else if(!failed.has(prior.state))continue;found.push({attemptId:prior.attempt_id,sessionID:prior.session_id,state:'failed',tools:[] as ToolSummary[],toolsTotal:0,usage:null,previousRun:true,...(error?{error}:{})});}return found;};
  const agents=await mapBatches(calls,8,async call=>{
   const cacheKey=service.store.root+':'+ownerToken+':'+run.physicalId+':'+call.ordinal+':'+call.attempt_id+':'+(call.blob??'')+':'+expiredAt;
   if(!sidebar&&call.blob){const hit=settledViews.get(cacheKey);if(hit){outcomes.set('agent-'+call.ordinal,hit.ok as boolean);return {...hit.agent} as never;}}
   else if(!sidebar){const hit=liveViews.get(cacheKey+':'+call.state);if(hit&&Date.now()-hit.at<liveTtlMs){if(hit.ok!==undefined)outcomes.set('agent-'+call.ordinal,hit.ok);return {...hit.agent} as never;}}
   let complete=true;
   const spec=JSON.parse(call.spec),records=recordsByOrdinal.get(call.ordinal)??[],latest=attemptInspection(service.store,run.physicalId,call.attempt_id,expiredAt,call.ordinal);
   let effort=latest?.effort??spec.effort??null,resolvedModel:unknown=null,effortNote:string|null=null;
   let child:Awaited<ReturnType<typeof sessionGet>>|undefined;
   if(!sidebar)try{child=await ctx.session.get({sessionID:call.session_id});const metadata=child.metadata?.ultracode as {effort?:string;effortNote?:string;model?:unknown}|undefined;effort=metadata?.effort??effort;resolvedModel=child.model??metadata?.model??null;effortNote=metadata?.effortNote??null;}catch{complete=false;}
   effortNote??=latest?.effortNote??null;
   let current:string|null=null,startedAt:number|null=null,endedAt:number|null=null,providerRetry:ProviderRetry|null=null;
   const attempts=[];
   for(const attempt of records){
    const isCurrent=attempt.id===call.attempt_id,observed=isCurrent?latest:attemptInspection(service.store,run.physicalId,attempt.id,expiredAt,call.ordinal);
    let tools:ToolSummary[]=observed?.tools.slice(-20).map(t=>({tool:t.name,state:t.state,...(t.title?{title:short(t.title)}:{})}))??[],usage=observed?.usage??null;
    const attemptKey=cacheKey+':'+attempt.id,memo=!sidebar&&!isCurrent&&expiredAt===null?attemptViews.get(attemptKey):undefined;
    let toolsTotal=observed?.toolsTotal??observed?.tools.length??0;
    if(sidebar){
     const live=liveSidebar&&isCurrent?sidebarViews.get(livePrefix+attempt.session_id):undefined;
     const retry=observed?.providerRetry;if(isCurrent&&retry)providerRetry={...retry,at:Date.parse(retry.at)};
     if(live){startedAt=live.startedAt??null;endedAt=live.endedAt??null;if(running.has(call.state)&&live.at>=(Date.parse(observed?.observedAt??'')||0)){
       toolsTotal=Math.max(toolsTotal,live.toolsTotal);
      if(live.tools.size)tools=[...live.tools.values()].map(t=>({...t}));usage=live.usage?{...live.usage}:usage;if(live.providerRetry!==undefined)providerRetry=live.providerRetry&&{...live.providerRetry};}}
     toolsTotal=Math.max(toolsTotal,tools.length);
    }else if(memo){tools=memo.tools;usage=memo.usage as typeof usage;toolsTotal=tools.length;}
    else if(expiredAt===null)try{
     const messages=await readActiveTranscript(ctx,attempt.session_id),assistants=messages.filter(m=>m.type==='assistant');
     if(isCurrent){const last=messages.at(-1) as {type?:string;time?:{completed?:number};retry?:{at?:unknown;attempt?:unknown;error?:{message?:unknown}}}|undefined;if(last?.type==='assistant'&&!last.time?.completed&&typeof last.retry?.at==='number')providerRetry={at:last.retry.at,attempt:Number(last.retry.attempt)||0,reason:String(last.retry.error?.message??'provider retry').slice(0,200)};
      for(const {time} of assistants){if(!time)continue;startedAt=Math.min(startedAt??Infinity,time.created);if(typeof time.completed==='number')endedAt=Math.max(endedAt??-Infinity,time.completed);}if(!child?.outcome)endedAt=null;}
     const cut=messages[0];
     // A settled inspection includes the witnessed prefix; an active suffix cannot replace it.
     if(!observed||!attempt.blob||cut?.type!=='compaction'||cut.status!=='completed'){
      tools=snapshotTools(assistants.flatMap(m=>m.content.filter(c=>c.type==='tool')));toolsTotal=tools.length;usage=nativeUsage(assistants)??usage;if(!isCurrent)remember(attemptViews,attemptKey,{tools,usage});
     }
    }catch{complete=false;}
    if(isCurrent)current=toolTitle(tools);
    let error:OutcomeSummary['error'];const ref=!sidebar&&attempt.blob?{hash:attempt.blob,bytes:attempt.bytes!}:isCurrent&&call.blob?{hash:call.blob,bytes:call.bytes!}:null;
    if(ref)try{const settled=isCurrent&&call.blob===ref.hash,result=settled?await outcomeView(service.store,projectKey,ref):await service.store.readArtifact(ref) as OutcomeSummary;if(settled)outcomes.set('agent-'+call.ordinal,result.ok);if(sidebar)usage??=result.usage?{...result.usage}:null;if(!result.ok&&result.error)error={code:result.error.code,message:result.error.message,...(!sidebar&&result.error.output!==undefined?{output:result.error.output.slice(0,16384)}:{})};}catch{}
    attempts.push({attemptId:attempt.id,sessionID:attempt.session_id,state:attempt.state,tools:tools.slice(-20),toolsTotal:expiredAt===null?toolsTotal:0,usage,...(expiredAt!==null?{detailsExpiredAt:expiredAt}:{}),...(error?{error}:{})});
   }
   const currentAttempt=attempts.find(a=>a.attemptId===call.attempt_id);
   resolvedModel??=latest?.model??null;
   if(!resolvedModel){const selected=spec.model??models()[spec.role];if(typeof selected==='string'&&selected.includes('/')){const slash=selected.indexOf('/');resolvedModel={providerID:selected.slice(0,slash),id:selected.slice(slash+1)};}}
   const state=call.state;if(call.blob&&!outcomes.has('agent-'+call.ordinal)){try{const result=await outcomeView(service.store,projectKey,{hash:call.blob,bytes:call.bytes!});outcomes.set('agent-'+call.ordinal,result.ok);}catch{}}
   const earlier=sidebar?[]:await priorFailures(call);
   const retries=earlier.length+records.filter(a=>a.state==='stalled').length;
   if(retries)spec.label+=' (retry '+retries+')';
   attempts.unshift(...earlier);
   const agent={agentId:'agent-'+call.ordinal,label:spec.label,role:spec.role,effort,resolvedModel,effortNote,...(spec.phase?{phase:spec.phase}:{}),state,displayState:displayState(outcomes.get('agent-'+call.ordinal)===false?'failed':state,running.has(state),false),startedAt,endedAt,usage:currentAttempt?.usage??null,sessionID:currentAttempt?.sessionID??null,current,providerRetry:running.has(state)?providerRetry:null,attempts};
   if(!call.blob||!complete)viewComplete=false;
   if(!sidebar&&call.blob&&complete)remember(settledViews,cacheKey,{agent:{...agent},ok:outcomes.get('agent-'+call.ordinal)});
   else if(!sidebar&&!call.blob)remember(liveViews,cacheKey+':'+call.state,{at:Date.now(),agent:{...agent},ok:outcomes.get('agent-'+call.ordinal)});
   return agent;
  });
  const finalExpiry=inspectionExpiredAt(service.store,run.physicalId);if(finalExpiry!==null)for(const agent of agents){agent.current=null;for(const attempt of agent.attempts){attempt.tools=[];attempt.toolsTotal=0;Object.assign(attempt,{detailsExpiredAt:finalExpiry});}}
  const logs=events.filter(e=>e.type==='LogRecorded').map(e=>String(JSON.parse(e.payload).message));
  const title=events.find(e=>e.type==='WorkflowTitled');const phases=phaseTree(events,agents,row.state);
  const settled=events.filter(e=>e.type==='RunSettled'||e.type==='ServiceBlocked').at(-1);const error=settled?JSON.parse(settled.payload):null;const delivery=sidebar?null:service.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(run.physicalId) as {blob:string;bytes:number}|null;
  const completion=delivery?await completionView(service.store,{hash:delivery.blob,bytes:delivery.bytes}):undefined,admission=service.workflowAdmission?.(run.physicalId)??{admissionState:null,queueReason:null},launch=launchPresentation(service.store,run.physicalId,row.state);
  runs.push({isolations:isolations(service.store,run.physicalId),logs,id:run.id,title:title?JSON.parse(title.payload).title:'Workflow',state:row.state,...admission,displayState:admission.admissionState==='queued'?'queued' as const:displayState(row.state==='succeeded'&&agents.some(a=>a.displayState==='failed')?'failed':row.state,agents.some(a=>running.has(a.state)),!!false),...launch,createdAt,updatedAt,workspace:snapshot.workspace,worktree,branch,originSessionID:snapshot.origin,originTitle:title0,progress:{agentsTotal:agents.length,agentsDone:agents.filter(a=>outcomes.get(a.agentId)===true||(!outcomes.has(a.agentId)&&['settled','succeeded','completed'].includes(a.state))).length,agentsRunning:agents.filter(a=>running.has(a.state)).length,agentsFailed:agents.filter(a=>outcomes.get(a.agentId)===false||failed.has(a.state)).length},...(error?.error||error?.message?{error:error.error??error.message}:{}),...completion,phases,agents});
  Object.assign(runs[runs.length-1]!,{recovery:events.filter(e=>['WorkspaceChangeWarning','AttemptUncertain','ReadOnlyRerun'].includes(e.type)).map(e=>({type:e.type,...JSON.parse(e.payload)})),restartCount:events.filter(e=>e.type==='AutoResumed').length,retryCount:previousRuns.length});
  const inspectionWarning=service.inspectionWarning?.(run.physicalId);if(inspectionWarning)Object.assign(runs[runs.length-1]!,{inspectionWarning});
  const waits=events.filter(e=>e.type==='LimitWait').map(e=>JSON.parse(e.payload) as import('../supervisor/limit-waits').LimitWait),continued=new Set(events.filter(e=>e.type==='LimitContinuation').map(e=>JSON.parse(e.payload).waitNumber));
  const pending=waits.filter(w=>{const call=calls.find(call=>call.ordinal===w.ordinal);return !continued.has(w.waitNumber)&&call?.attempt_id===w.attemptId&&!call.blob;});
  const retries=agents.map(a=>a.providerRetry).filter((v):v is ProviderRetry=>!!v).sort((a,b)=>a.at-b.at);Object.assign(runs[runs.length-1]!,{limitWaitCount:waits.length,limitWait:pending[0]??null,providerRetry:retries.at(-1)??null});for(const agent of agents)Object.assign(agent,{limitWait:pending.find(w=>'agent-'+w.ordinal===agent.agentId)??null});
  let cachedView=reusable?.stamp===settledStamp?reusable.view:undefined,expiresAt=reusable?.expiresAt??0;
  if(terminal.has(row.state)&&!sidebar&&!inspectionWarning&&!pending.length){const {result:_result,resultText:_text,...view}=runs[runs.length-1]! as Record<string,unknown>;cachedView=structuredClone(view);expiresAt=viewComplete?Infinity:now+INCOMPLETE_VIEW_MS;}
  if(!cachedEvents||!sidebar){terminalViews.delete(settledKey);if(terminalViews.size>=TERMINAL_VIEWS_MAX)terminalViews.delete(terminalViews.keys().next().value!);
   terminalViews.set(settledKey,{stamp:settledStamp,seq:run.seq,view:cachedView,expiresAt,events:cachedEvents??(events.reduce((n,e)=>n+2*e.payload.length+64,0)<=32768?events:undefined)});}
 }
 return {runs:sidebar?sidebarRuns(runs as unknown as Run[],now) as unknown as typeof runs:runs};
}
