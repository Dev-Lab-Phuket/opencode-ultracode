import {randomUUID} from 'node:crypto';
import {archivedRun,assertReplayAvailable,type RunArchive} from '../storage/archives';
import {inspectionExpiredAt,recordSettlement} from '../storage/retention-store';
import {RetentionScheduler} from '../storage/retention-scheduler';
import {scheduleRunDigest,existingDigests} from '../storage/digests';
import {storedVerification} from '../storage/verification';
import {storedProblems} from '../storage/problems';
import {Store,hash,capacityError} from '../storage/store';
import {Controller,type Snapshot,type DurableAdapter,type Delivery,type Prepared} from '../supervisor/controller';
import {parseJSON,type JSONValue,canonical,object} from '../contracts/json';
import {publicInspection,boundInspections,type InspectableAdapter,type PublicInspection} from './inspection';
import {settleStop} from '../supervisor/stop';
import {AgentIsolation,isolationTable,isolations} from '../workspaces/agent-isolation';
import {limitWaits,pendingLimitWaits} from '../supervisor/limit-waits';
import type {Context} from '@opencode/plugin/promise/plugin';
import {RoadmapStore} from '../roadmap/store';
import type {RoadmapBinding} from '../roadmap/types';
import {completionVerification} from '../roadmap/completion';
import {untrackedLaunchNotice,withRejection} from '../roadmap/checkpoint';
import {git} from '../workspaces/git';
import {terminalRunStates} from './run-states';
import {launchPresentation} from './display';
import {runIdentity} from '../storage/workflow-sources';
export {terminalRunStates} from './run-states';
import {assertProgression} from '../roadmap/progression';
import type {RoadmapIntent} from '../roadmap/types';
export interface Authority {assert(resource:string):Promise<void>}
export interface ServiceDependencies {
 propose(controller:Controller,input:Record<string,unknown>,host?:Context):Promise<{id:string;identity:string;baseline:JSONValue}>;
 adapter(id:string,autoResume?:boolean):Promise<DurableAdapter&InspectableAdapter&{host?:Context;suspend?():void;dispose?():Promise<void>}>;
 delivery(origin:string,id?:string):Delivery;
 /** Called after each execution task ends, whatever its outcome. */
 settled?(id:string):void;
 /** Host an execution is about to bind to, so location migration also covers adapters still being built. */
 hostFor?(id:string):Context|undefined;
 baseline(workspace:string):Promise<JSONValue>;
}
const unavailable:DurableAdapter={async create(){throw Error('NATIVE_ADAPTER_NOT_INSTALLED');},async reconcile(){return {status:'unknown'};}};
type InspectFirstPage=Awaited<ReturnType<ControlService['firstInspectPage']>>|{run:ReturnType<ControlService['status']>;archive:RunArchive;detailsUnavailable:string;replayAvailable:boolean;agents:never[];events:never[];attempts:never[];verificationFailures:unknown;isolations:never[];limitWaitCount:number;result:{text:string;truncated:boolean};scriptPath:string|null|undefined};
type InspectResultPage={run:ReturnType<ControlService['status']>;result:{text:string;truncated:boolean;offset?:number;total?:number;nextOffset?:number}|null;source?:string};
export class ControlService {
 private tasks=new Map<string,Promise<void>>();private controllers=new Map<string,Controller>();private shutting=false;
 private inspectionWarnings=new Map<string,string>();
 retentionScheduler?:RetentionScheduler;
 configureRetention(setting:unknown=undefined){if(this.retentionScheduler)this.retentionScheduler.assertPolicy(setting);else this.retentionScheduler=new RetentionScheduler(this.store,setting);}
 startRetention(){if(!this.shutting)this.retentionScheduler?.start();}
 catalogMigration:{migrated:number;skipped:number;done:boolean;lastError?:string}={migrated:0,skipped:0,done:false};
 private catalogTimer?:ReturnType<typeof setTimeout>;
 /** Background, batched migration of settled runs' inline saved-workflow catalogs to shared references.
  * Yields between batches and retries while snapshot readers or retention hold the store. */
 startCatalogMigration(batch=20,pause=50){let cursor=0;const step=()=>{this.catalogTimer=undefined;if(this.shutting)return;let delay=pause;
  try{const result=this.store.migrateCatalogs(cursor,batch);cursor=result.cursor;this.catalogMigration={migrated:this.catalogMigration.migrated+result.migrated,skipped:this.catalogMigration.skipped+result.skipped,done:result.done};if(result.done)return;}
  catch(error){if(!/RETENTION_BUSY/.test(String(error))){this.catalogMigration={...this.catalogMigration,lastError:String(error).slice(0,300)};return;}delay=1000;}
  this.catalogTimer=setTimeout(step,delay);this.catalogTimer.unref?.();};
  this.catalogTimer=setTimeout(step,pause);this.catalogTimer.unref?.();}
 inspectionWarning(id:string){return this.inspectionWarnings.get(id);}
 constructor(readonly store:Store,private deps:ServiceDependencies){store.assertOwner();isolationTable(store);store.db.exec('CREATE TABLE IF NOT EXISTS proposal_revisions(run_id TEXT NOT NULL,revision INTEGER NOT NULL,proposal_id TEXT NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(run_id,revision));CREATE TABLE IF NOT EXISTS native_inspection(run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,attempt_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,ordinal));CREATE TABLE IF NOT EXISTS native_attempt_details(run_id TEXT NOT NULL,attempt_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,attempt_id))');this.initializeViewTimes();}
 private initializeViewTimes(){this.store.db.exec('CREATE TABLE IF NOT EXISTS view_times(run_id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,seq INTEGER NOT NULL)');}
 /** Presentation metadata only: never changes execution, history or roadmap evidence. */
 dismiss(id:string){return this.store.transaction(()=>{const actual=this.resolve(id);if(!terminalRunStates.has(this.store.head(actual).state))throw Error('DISMISS_REQUIRES_TERMINAL');const stable=this.stableId(actual);this.store.db.query('INSERT INTO run_dismissals VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET attempt_id=excluded.attempt_id').run(stable,actual);return {requested:'dismiss',id:stable};});}
 undismiss(id:string){return this.store.transaction(()=>{const stable=this.stableId(id);this.store.db.query('DELETE FROM run_dismissals WHERE run_id=?').run(stable);return {requested:'undismiss',id:stable};});}
 isDismissed(id:string){const actual=this.resolve(id);return terminalRunStates.has(this.store.head(actual).state)&&!!this.store.db.query('SELECT 1 FROM run_dismissals WHERE run_id=? AND attempt_id=?').get(this.stableId(actual),actual);}
 private desired=new Map<string,'pause'|'stop'>();
 private restarting=new Set<string>();
 private adapters=new Map<string,DurableAdapter&InspectableAdapter&{host?:Context;suspend?():void}>();
 private migrating=new Set<string>();
private binding=new Map<string,Context>();
 private bindRevision(id:string,retryOf?:{stable:string;latest:string},binding?:RoadmapBinding,reportingDisabled=false,launchPlan?:Record<string,unknown>,origin?:string,milestoneId?:string,intent?:RoadmapIntent){
  this.initializeViewTimes();const identity=this.store.head(id).identity;let revision=1;
  if(retryOf){const latest=this.revision(retryOf.stable);if(latest.proposal_id!==retryOf.latest||!this.retryable(latest.proposal_id)){this.store.transaction(()=>{this.store.db.query("UPDATE runs SET state='stopped' WHERE id=? AND state='awaiting_approval'").run(id);this.store.event(id,'RetryRejected',{runId:retryOf.stable});});throw Error('RETRY_RUN_ACTIVE: '+retryOf.stable+' has a newer or active attempt');}revision=latest.revision+1;}
  const stable=retryOf?.stable??id;
  this.store.transaction(()=>{
   if(retryOf)this.store.event(id,'RetryOf',{runId:stable,revision,previous:retryOf.latest});
   this.store.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(stable,revision,id,identity);
   const roadmaps=new RoadmapStore(this.store,true);
   if(launchPlan){const roadmap=roadmaps.create(launchPlan);binding={roadmapId:roadmap.id,milestoneId:milestoneId!.trim(),...(intent?{intent}:{})};}
   if(binding){roadmaps.bindRun(binding,stable);const metadata=this.roadmapMetadata(binding);this.store.event(id,'RoadmapBound',{roadmapId:binding.roadmapId,milestoneId:binding.milestoneId,intent:binding.intent??'implementation',scopeKey:metadata.scopeKey});if(origin&&(launchPlan||!roadmaps.list(origin).selectedRoadmapId))roadmaps.select(origin,binding.roadmapId);}
   if(reportingDisabled)this.store.event(id,'RoadmapReportingDisabled',{});
   const now=Date.now();this.store.db.query('INSERT INTO view_times VALUES(?,?,?,?)').run(id,now,now,this.store.head(id).seq);
  });
  return {id:stable,revision,identity,...(binding?{roadmap:this.roadmapMetadata(binding)}:{})};
 }
 private roadmapMetadata(binding:RoadmapBinding){const roadmap=new RoadmapStore(this.store,true).get(binding.roadmapId),milestone=roadmap.milestones.find(m=>m.id===binding.milestoneId)!;return {...binding,title:roadmap.title,scopeKey:milestone.scopeKey,acceptance:milestone.acceptance,revision:roadmap.revision};}
 /** A workflow attempt can be retried in place only once it has settled and nothing is still executing it. */
 private retryable(physicalId:string){return ['succeeded','failed','stopped'].includes(this.store.head(physicalId).state)&&!this.tasks.has(physicalId);}
 private retrying=new Set<string>();
 async propose(input:Record<string,unknown>,host?:Context,retryOf?:{stable:string;latest:string}){return this.store.withRetentionRead(()=>this.proposeDetails(input,host,retryOf));}
 private async proposeDetails(input:Record<string,unknown>,host?:Context,retryOf?:{stable:string;latest:string}){
  if(this.shutting)throw Error('SERVICE_STOPPING');
  const enabled=host?host.options.roadmaps!==false:this.store.roadmaps,roadmaps=new RoadmapStore(this.store,enabled),previous=retryOf?roadmaps.binding(retryOf.stable):undefined;
  let binding:RoadmapBinding|undefined,launchPlan:Record<string,unknown>|undefined;
  if(enabled){
   if(retryOf&&input.roadmapPlan!==undefined)throw Error('ROADMAP_RETRY_BINDING_MISMATCH');
   if(input.roadmapPlan!==undefined&&input.roadmapId!==undefined)throw Error('ROADMAP_PLAN_CONFLICT');
   if(input.roadmapPlan!==undefined)launchPlan=roadmaps.validatePlan(input.roadmapPlan,input.origin,input.milestoneId,input.roadmapIntent);
   else if(input.roadmapId!==undefined||input.milestoneId!==undefined){let roadmapId=input.roadmapId;if(roadmapId===undefined){roadmapId=previous?.roadmapId??roadmaps.list(input.origin as string).selectedRoadmapId;if(!roadmapId)throw Error('ROADMAP_SELECTION_REQUIRED');}binding=roadmaps.validateBinding({roadmapId,milestoneId:input.milestoneId,roadmapIntent:input.roadmapIntent??previous?.intent});}
   if(previous&&binding&&(binding.roadmapId!==previous.roadmapId||binding.milestoneId!==previous.milestoneId))throw Error('ROADMAP_RETRY_BINDING_MISMATCH');
   binding=previous??binding;if(previous&&input.roadmapIntent!==undefined&&input.roadmapIntent!==(previous.intent??'implementation'))throw Error('ROADMAP_RETRY_BINDING_MISMATCH');if(binding)assertProgression(roadmaps.get(binding.roadmapId),binding);else if(!launchPlan&&input.roadmapIntent!==undefined)throw Error('ROADMAP_BINDING_REQUIRED');
  }else if(input.roadmapId!==undefined||input.milestoneId!==undefined||input.roadmapPlan!==undefined||input.roadmapIntent!==undefined)throw Error('ROADMAPS_DISABLED');
  if(enabled&&host&&(binding||launchPlan)){if(typeof input.origin!=='string')throw Error('ORIGIN_REQUIRED');await host.permission.assert({sessionID:input.origin,action:'ultracode.roadmap',resources:[launchPlan?'create':binding!.roadmapId]});}
  const controller=new Controller(this.store,unavailable),proposed=await this.deps.propose(controller,input,host);
  if(input.workflowBinding!==undefined){canonical(input.workflowBinding);this.store.transaction(()=>{const row=this.store.get(proposed.id),snapshot=object(parseJSON(row.snapshot)),policy=object(snapshot.policy),bound={...snapshot,policy:{...policy,workflow:input.workflowBinding}},identity=runIdentity(this.store,bound);this.store.db.query('UPDATE runs SET snapshot=?,identity=? WHERE id=? AND state=?').run(canonical(bound),identity,proposed.id,'awaiting_approval');this.store.event(proposed.id,'WorkflowBound',{workflow:input.workflowBinding});});}
  return this.bindRevision(proposed.id,retryOf,binding,!enabled&&!!previous,launchPlan,typeof input.origin==='string'?input.origin:undefined,input.milestoneId as string|undefined,input.roadmapIntent as RoadmapIntent|undefined);
 }
 /** Stored launch input of a run's latest attempt, for a retry that names only resumeFromRunId. */
 retryInput(id:string){let latest:string;try{latest=this.resolve(id);}catch{throw Error('RUN_NOT_FOUND: '+id);}assertReplayAvailable(this.store,latest);const snapshot=parseJSON(this.store.get(latest).snapshot) as unknown as Snapshot,policy=object(snapshot.policy);return {source:snapshot.source,...(policy.argsPresent!==false?{args:snapshot.args}:{}),...(typeof policy.budget==='number'?{budget:policy.budget}:{})} as Record<string,unknown>;}
 /** Finished attempt that did not do its job: failed, stopped, or settled with an unsuccessful agent. */
 async needsRetry(physicalId:string){if(archivedRun(this.store,physicalId))return false;const state=this.store.head(physicalId).state;if(['failed','stopped'].includes(state))return true;if(state!=='succeeded')return false;for(const call of this.store.calls(physicalId)){if(!call.blob)continue;try{const value=await this.store.readArtifact({hash:call.blob,bytes:call.bytes!}) as {ok?:boolean};if(value.ok===false)return true;}catch{}}return false;}
 /** The latest same-titled workflow from this origin, when it needs a retry. */
 private async sameTitleRetry(origin:unknown,title:string,workspace?:unknown){for(const run of this.runs()){const head=this.store.head(run.physicalId);if(head.origin!==origin||this.title(run.physicalId)!==title||(workspace!==undefined&&head.workspace!==workspace))continue;return this.retryable(run.physicalId)&&await this.needsRetry(run.physicalId)?run.physicalId:undefined;}return undefined;}
 async run(input:Record<string,unknown>,host?:Context){
  let retryOf:{stable:string;latest:string}|undefined,priorTitle:string|undefined,linked=false;
  if(input.resumeFromRunId===undefined&&input.retryByTitle===true&&typeof input.title==='string'&&input.title.trim()){const match=await this.sameTitleRetry(input.origin,input.title.trim().slice(0,160),input.workspace);if(match){input={...input,resumeFromRunId:match};linked=true;}}
  if(input.resumeFromRunId!==undefined){if(typeof input.resumeFromRunId!=='string')throw Error('RESUME_RUN_ID_REQUIRED');let latest:string;try{latest=this.resolve(input.resumeFromRunId);}catch{throw Error('RUN_NOT_FOUND: '+input.resumeFromRunId);}assertReplayAvailable(this.store,latest);const prior=this.store.head(latest);if(prior.origin!==input.origin)throw Error('RESUME_ORIGIN_MISMATCH');if(!this.retryable(latest))throw Error('RETRY_RUN_ACTIVE: wait for the run to finish, or stop it, before retrying');if(input.workspace!==undefined&&input.workspace!==prior.workspace)throw Error('RESUME_WORKSPACE_MISMATCH: a retry runs in the original workspace '+prior.workspace);retryOf={stable:this.stableId(latest),latest};priorTitle=this.title(latest);input={...input,resumeFromRunId:latest,workspace:prior.workspace};}
  if(retryOf){if(this.retrying.has(retryOf.stable))throw Error('RETRY_RUN_ACTIVE: a retry of this run is already starting');this.retrying.add(retryOf.stable);}
  try{
   const proposal=await this.propose(input,host,retryOf);const title=typeof input.title==='string'&&input.title.trim()?input.title.trim().slice(0,160):priorTitle??'Workflow';this.store.transaction(()=>this.store.event(this.revision(proposal.id).proposal_id,'WorkflowTitled',{title}));await this.approve(proposal.id,proposal.revision,{assert:async()=>{}});
   // Advisory only and never on a retry: the run has already been designed and replays its succeeded agents.
   const sequential=!retryOf&&input.sequentialWarnings!==false&&typeof input.source==='string'?(await import('../library/lint')).sequentialWarning(input.source):'';
   return (sequential?sequential+' ':'')+(linked?'A workflow with this title from this session needs a retry, so this launch continues it instead of starting a new one. Use resumeFromRunId explicitly next time. ':'')+(retryOf?'Retrying workflow: '+title+' (attempt '+proposal.revision+'). Agents that succeeded in the previous attempt are replayed from the journal; execution resumes at the first agent that did not succeed.':'Started workflow: '+title+'.')+' Running in the background. Do not poll, sleep or check status: end your turn now. The result is delivered to this session automatically when the run finishes and resumes you. Script: '+this.source(proposal.id).scriptPath+(proposal.roadmap?' Tracked on roadmap "'+proposal.roadmap.title+'" as milestone '+proposal.roadmap.milestoneId+'; finish with a top-level roadmapVerification covering its acceptance to mark it verified.':typeof input.origin==='string'&&(host?host.options.roadmaps!==false:this.store.roadmaps)?untrackedLaunchNotice(this.store,input.origin):'');
  }finally{if(retryOf)this.retrying.delete(retryOf.stable);}
 }
 title(physicalId:string){const archive=archivedRun(this.store,physicalId);if(archive)return archive.title;const row=this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='WorkflowTitled' ORDER BY seq DESC LIMIT 1").get(physicalId) as {payload:string}|null;return row?String(JSON.parse(row.payload).title):undefined;}
 revision(id:string,revision?:number){const alias=this.store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string}|null;const stable=alias?.run_id??id;const row=this.store.db.query('SELECT * FROM proposal_revisions WHERE run_id=? '+(revision?'AND revision=? ':'')+'ORDER BY revision DESC LIMIT 1').get(...(revision?[stable,revision]:[stable])) as {run_id:string;revision:number;proposal_id:string;identity:string}|null;if(!row){const standalone=this.store.head(id);if(revision!==undefined&&revision!==1)throw Error('REVISION_NOT_FOUND');return {run_id:id,revision:1,proposal_id:id,identity:standalone.identity};}return row;}
 async approve(id:string,revision:number,authority:Authority){const current=this.revision(id);if(current.revision!==revision)throw Error('STALE_REVISION');const row=this.store.head(current.proposal_id);if(row.state!=='awaiting_approval')throw Error('LAUNCH_STATE');await authority.assert('ultracode:launch:'+id+':revision:'+revision+':'+current.identity);this.store.assertOwner();const latest=this.store.head(current.proposal_id);if(latest.state!=='awaiting_approval')throw Error('LAUNCH_STATE');if(this.revision(id).revision!==revision||latest.identity!==current.identity)throw Error('APPROVAL_INPUT_CHANGED');new Controller(this.store,unavailable).approve(current.proposal_id,current.identity);this.background(current.proposal_id);return {requested:'launch',id,revision,state:'requested'};}
 private background(id:string){if(this.tasks.has(id)||this.shutting)throw Error('RUN_ALREADY_ACTIVE');const task=this.execute(id).finally(async()=>{this.store.transaction(()=>this.store.db.query('UPDATE view_times SET updated_at=?,seq=? WHERE run_id=?').run(Date.now(),this.store.head(id).seq,id));try{await this.observeRoadmap(id);}catch(error){this.store.transaction(()=>this.store.event(id,'RoadmapReportingFailed',{message:String(error)}));}scheduleRunDigest(this.store,id);this.tasks.delete(id);this.controllers.delete(id);try{this.deps.settled?.(id);}catch{/* presentation only */}});this.tasks.set(id,task);void task.catch(()=>{});}
 private delivery(id:string,origin:string):Delivery{const target=this.deps.delivery(origin,id);return {inspect:key=>target.inspect(key),send:(key,value)=>{const records=isolations(this.store,id);const recovery=this.store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('WorkspaceChangeWarning','AttemptUncertain','ReadOnlyRerun') ORDER BY seq").all(id);return target.send(key,records.length||recovery.length?{result:value,...(records.length?{isolations:records}:{}),...(recovery.length?{recovery}:{})}:value);}};}
 async observeRoadmap(id:string){if(archivedRun(this.store,id))return;return this.store.withRetentionRead(()=>this.observeRoadmapDetails(id));}
 private async observeRoadmapDetails(id:string){
  const roadmap=new RoadmapStore(this.store);if(!roadmap.enabled||this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RoadmapReportingDisabled' LIMIT 1").get(id)||!roadmap.binding(this.stableId(id)))return;
  const state=this.store.head(id).state;if(!['succeeded','failed','stopped','needs_attention'].includes(state))return;
  // Only the latest attempt reports; a late observation of an older attempt would supersede newer evidence.
  if(this.resolve(this.stableId(id))!==id)return;
  roadmap.observe(this.stableId(id),id,state);
  // Completion evidence already recorded: skip reading and hashing the result artifact.
  if(this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RoadmapCompletionVerified','RoadmapCompletionRejected') LIMIT 1").get(id))return;
  const delivery=this.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(id) as {blob:string;bytes:number}|null;
  const prepared=this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='NotificationPrepared' AND json_extract(payload,'$.hash')=? AND json_extract(payload,'$.bytes')=?").get(id,delivery?.blob??'',delivery?.bytes??-1);
  let receipt:unknown;
  if(delivery&&prepared){try{const value=await this.store.readArtifact({hash:delivery.blob,bytes:delivery.bytes});const record=value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;receipt=completionVerification(record&&Array.isArray(record.verificationFailures)&&Object.hasOwn(record,'result')?record.result:value);}catch{}}
  if(receipt===undefined||this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RoadmapCompletionVerified','RoadmapCompletionRejected') LIMIT 1").get(id))return;
  try{
   if(state!=='succeeded')throw Error('ROADMAP_COMPLETION_UNSAFE_ATTEMPT');
   if(this.resolve(id)!==id)throw Error('ROADMAP_COMPLETION_ATTEMPT_STALE');
   const snapshot={workspace:String(this.store.head(id).workspace)};
   const branch=await git(snapshot.workspace,'symbolic-ref','--short','HEAD'),commit=await git(snapshot.workspace,'rev-parse','HEAD');
   if(await git(snapshot.workspace,'status','--porcelain'))throw Error('ROADMAP_COMPLETION_WORKSPACE_DIRTY');
   this.store.transaction(()=>{if(this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RoadmapCompletionVerified','RoadmapCompletionRejected') LIMIT 1").get(id))return;roadmap.complete(this.stableId(id),id,receipt,{branch,commit});if(!this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='RoadmapCompletionRejected' LIMIT 1").get(id))this.store.event(id,'RoadmapCompletionVerified',{binding:roadmap.binding(this.stableId(id)),commit,branch});else this.noteRejections(id);});
  }catch(error){const message=String(error).slice(0,1024);
   // Rejections found after the completion text was prepared (dirty or moved workspace, stale scope) commit together with their notice.
   this.store.transaction(()=>{if(!this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RoadmapCompletionVerified','RoadmapCompletionRejected') LIMIT 1").get(id)){this.store.event(id,'RoadmapCompletionRejected',{message});this.noteRejections(id);}});}
 }
 /** Adds every recorded roadmap rejection cause to a completion text that has not been sent yet; a sent text is never changed.
  * Runs inside the transaction that records a rejection and again before each delivery attempt, so a missed write is repaired before sending. */
 private noteRejections(id:string){
  const row=this.store.db.query("SELECT d.id,t.text FROM completion_deliveries d JOIN delivery_texts t ON t.id=d.id WHERE d.run_id=? AND d.state='prepared'").get(id) as {id:string;text:string}|null;if(!row)return;
  const messages=(this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RoadmapCompletionRejected' ORDER BY seq").all(id) as {payload:string}[]).map(e=>{try{return String(JSON.parse(e.payload).message??'');}catch{return '';}}).filter(Boolean);if(!messages.length)return;
  const binding=new RoadmapStore(this.store,true).binding(this.stableId(id));if(!binding)return;
  const text=messages.reduce((value,message)=>withRejection(value,binding.milestoneId,message),row.text);
  if(text!==row.text)this.store.db.query('UPDATE delivery_texts SET text=? WHERE id=?').run(text,row.id);
 }
 /** Every delivery path repairs the rejection notice first; a failed write throws and blocks the send. */
 private async deliverCompletion(controller:Controller,id:string,origin:string){this.store.transaction(()=>this.noteRejections(id));await controller.deliver(id,this.delivery(id,origin));}
 private async reportRoadmap(id:string){try{await this.observeRoadmap(id);}catch(error){this.store.transaction(()=>this.store.event(id,'RoadmapReportingFailed',{message:String(error)}));}}
 private async execute(id:string){return this.store.withRetentionRead(()=>this.executeDetails(id));}
 private async executeDetails(id:string){
  let adapter:(DurableAdapter&InspectableAdapter&{suspend?():void;dispose?():Promise<void>})|undefined;
  const row=this.store.get(id),snapshot=parseJSON(row.snapshot) as unknown as Snapshot;
  try{
   // Controller admission rechecks progression after reconciling any owned active sessions.
   const binding=this.deps.hostFor?.(id);if(binding)this.binding.set(id,binding);
   try{adapter=await this.deps.adapter(id,this.restarting.has(id));}finally{this.binding.delete(id);}this.adapters.set(id,adapter);
   const inspect=adapter.inspect?.bind(adapter);
   const controller=new Controller(this.store,adapter,undefined,inspect&&adapter.releaseTranscript?async p=>{const warning=await this.observeInspection(p,inspect,true);if(warning)this.setInspectionWarning(id,warning);}:undefined);this.controllers.set(id,controller);
   if(this.shutting||this.migrating.has(id)){adapter.suspend?.();return;}
   if(this.stopRequested(id)){await settleStop(this.store,adapter,id);return;}
   const execution=controller.execute(id,row.identity,snapshot.baseline);if(this.desired.get(id)==='pause'){await Promise.resolve();controller.pause(id);}
   await execution;const state=this.store.head(id).state;
   if(this.shutting||this.migrating.has(id))return;
   if(['succeeded','failed','stopped'].includes(state))await new AgentIsolation(this.store,snapshot.workspace).settle(id);await this.refreshInspection(id);if(['succeeded','failed','stopped'].includes(state)){if(state!=='succeeded')await controller.prepareDelivery(id,{state,error:(this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RunSettled' ORDER BY seq DESC LIMIT 1").get(id) as {payload:string}|null)?.payload??state});await this.reportRoadmap(id);try{await this.deliverCompletion(controller,id,snapshot.origin);}catch(error){this.store.transaction(()=>this.store.event(id,'NotificationUncertain',{message:String(error)}));}}
  }catch(error){if(this.shutting||this.migrating.has(id))return;this.store.transaction(()=>{this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('failed',id);this.store.event(id,'ServiceBlocked',{message:String(error)});});try{const controller=new Controller(this.store,unavailable);await controller.prepareDelivery(id,{state:'failed',error:String(error)});await this.reportRoadmap(id);await this.deliverCompletion(controller,id,snapshot.origin);}catch(deliveryError){this.store.transaction(()=>this.store.event(id,'NotificationUncertain',{message:String(deliveryError)}));}}
  finally{if(!this.shutting&&!this.migrating.has(id))this.store.transaction(()=>recordSettlement(this.store,id,this.store.retentionClock()));if(this.shutting||this.migrating.has(id))adapter?.suspend?.();this.adapters.delete(id);this.desired.delete(id);this.restarting.delete(id);await adapter?.dispose?.();}
 }
 async refreshInspection(id:string):Promise<PublicInspection[]>{if(archivedRun(this.store,id))return [];return this.store.withRetentionRead(()=>this.refreshInspectionDetails(id));}
 private async refreshInspectionDetails(id:string):Promise<PublicInspection[]>{
  this.store.assertOwner();let warning:string|undefined,skippedSettled=false;const adapter=inspectionExpiredAt(this.store,id)===null?this.adapters.get(id):undefined;
  if(adapter?.inspect)for(const call of this.store.calls(id)){
   if(!['dispatching','settled','unknown'].includes(call.state))continue;
   // Settlement captured the bounded inspection before releasing the native transcript.
   if(call.blob&&adapter.releaseTranscript){skippedSettled=true;continue;}
   const prepared={runId:id,ordinal:call.ordinal,attemptId:call.attempt_id,sessionId:call.session_id,inputId:call.input_id,epoch:call.owner_epoch,spec:parseJSON(call.spec) as never};
   warning=await this.observeInspection(prepared,adapter.inspect.bind(adapter))??warning;
  }
  warning??=skippedSettled?this.inspectionWarnings.get(id):undefined;
  this.setInspectionWarning(id,warning);
  const rows=this.store.db.query("SELECT CASE WHEN i.payload='{}' THEN d.payload ELSE i.payload END AS payload FROM native_inspection i LEFT JOIN native_attempt_details d ON d.run_id=i.run_id AND d.attempt_id=i.attempt_id WHERE i.run_id=? ORDER BY i.ordinal").all(id) as {payload:string|null}[];
  return boundInspections(rows.filter(row=>row.payload).map(row=>({...parseJSON(row.payload!) as unknown as PublicInspection,...(warning?{warning}:{})})));
 }
 private setInspectionWarning(id:string,warning:string|undefined){
  if(warning){if(this.inspectionWarnings.size>=256)this.inspectionWarnings.delete(this.inspectionWarnings.keys().next().value!);this.inspectionWarnings.set(id,warning);}else this.inspectionWarnings.delete(id);
 }
 private async observeInspection(p:Prepared,inspect:NonNullable<InspectableAdapter['inspect']>,settling=false){
  const id=p.runId;if(inspectionExpiredAt(this.store,id)!==null)return;
  try{const observed=publicInspection(p,await inspect(p,settling)),payload=canonical(observed);this.store.transaction(()=>{if(inspectionExpiredAt(this.store,id)!==null)return;const current=this.store.call(id,p.ordinal);if(current?.attempt_id!==p.attemptId)throw Error('STALE_INSPECTION');if(current.blob&&!settling&&this.adapters.get(id)?.releaseTranscript)return;
   // A legacy ordinal payload can be unique. Preserve it before replacing its pointer.
   if(this.store.db.query("SELECT 1 FROM native_inspection i JOIN native_attempt_details d ON i.run_id=d.run_id AND i.attempt_id=d.attempt_id WHERE i.run_id=? AND i.ordinal=? AND i.payload!='{}' AND i.payload!=d.payload").get(id,p.ordinal))throw Error('INSPECTION_LEGACY_CONFLICT');
   this.store.db.query("INSERT OR IGNORE INTO native_attempt_details SELECT run_id,attempt_id,payload FROM native_inspection WHERE run_id=? AND ordinal=? AND payload!='{}'").run(id,p.ordinal);
   this.store.db.query('INSERT INTO native_attempt_details VALUES(?,?,?) ON CONFLICT(run_id,attempt_id) DO UPDATE SET payload=excluded.payload').run(id,p.attemptId,payload);
   this.store.db.query("INSERT INTO native_inspection VALUES(?,?,?,'{}') ON CONFLICT(run_id,ordinal) DO UPDATE SET attempt_id=excluded.attempt_id,payload='{}'").run(id,p.ordinal,p.attemptId);
  });}catch(error){
   // Fatal/ownership failures must never be downgraded into presentation warnings.
   if(!capacityError(error)&&((error as {code?:string})?.code?.startsWith('SQLITE')||/OWNER|HISTORY_CORRUPT/.test(String(error))))throw error;
   try{this.store.assertOwner();}catch(ownerError){if(capacityError(error)&&String(ownerError).includes('OWNER_UNAVAILABLE'))throw error;throw ownerError;}return capacityError(error)?'INSPECTION_CAPACITY: last successful inspection retained; increase projectCapacityBytes or free disk space.':'INSPECTION_UNAVAILABLE: last successful inspection retained.';
  }
 }
 resolve(id?:string){if(id)return this.revision(id).proposal_id;const runs=this.runs().filter(r=>!['succeeded','failed','stopped','superseded'].includes(r.state));if(runs.length!==1)throw Error('RUN_ID_REQUIRED');return runs[0].physicalId;}
 /** Latest attempt of every workflow, from the run-header index: never loads a run snapshot. */
 runs(){this.store.assertOwner();const rows=this.store.db.query("SELECT r.id AS physicalId,p.run_id AS id,r.state,r.parent,r.seq,r.calls,r.attempts,json_extract(r.snapshot,'$.origin') AS origin,json_extract(r.snapshot,'$.workspace') AS workspace FROM proposal_revisions p JOIN "+this.store.runHeads.replace(/^runs/,'runs r')+' ON r.id=p.proposal_id WHERE p.revision=(SELECT MAX(q.revision) FROM proposal_revisions q WHERE q.run_id=p.run_id) ORDER BY r.rowid DESC').all() as {id:string;physicalId:string;state:string;parent:string|null;seq:number;calls:number;attempts:number;origin:string|null;workspace:string|null}[];return rows;}
 stableId(id:string){return this.revision(id).run_id;}
 restartCount(id:string){const archive=archivedRun(this.store,id);if(archive)return archive.restartCount;return (this.store.db.query("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'").get(id) as {n:number}).n;}
 status(id:string){const actual=this.resolve(id),row=this.store.head(actual),restartCount=this.restartCount(actual),admission=this.workflowAdmission(actual);return {...(archivedRun(this.store,actual)?{archive:archivedRun(this.store,actual),archivedAt:archivedRun(this.store,actual)!.archivedAt,replayAvailable:false,detailsUnavailable:'HISTORY_EXPIRED'}:{}),id:this.stableId(actual),identity:row.identity,state:row.state,...admission,displayState:admission.admissionState==='queued'?'queued':row.state,...launchPresentation(this.store,actual,row.state),restartCount,...(restartCount?{restartMessage:'Restart recovery requested ('+restartCount+')'}:{}),generation:row.generation,seq:row.seq,callsCount:row.calls,attemptsCount:row.attempts,parent:row.parent,active:this.tasks.has(actual),calls:this.store.calls(actual).map(c=>({agentId:'agent-'+c.ordinal,state:c.state,released:c.release_seq!==null,attemptId:c.attempt_id}))};}
 workflowAdmission(id:string){const actual=this.resolve(id),state=this.store.head(actual).state;const admissionState=['running','recovering','awaiting_approval'].includes(state)?this.controllers.get(actual)?.admissionState(actual)??null:null;return {admissionState,queueReason:admissionState==='queued'?'Waiting for a workflow slot (server-wide capacity).':null};}
 /** The first page (no offset) carries full run detail; later result pages carry only run status and the page. */
 inspect(id:string,includeSource?:boolean,resultOffset?:0):Promise<InspectFirstPage>;
 inspect(id:string,includeSource:boolean,resultOffset:number):Promise<InspectFirstPage|InspectResultPage>;
 async inspect(id:string,includeSource=false,resultOffset=0):Promise<InspectFirstPage|InspectResultPage>{if(!Number.isSafeInteger(resultOffset)||resultOffset<0)throw Error('RESULT_OFFSET');const actual=this.resolve(id),archive=archivedRun(this.store,actual);if(archive)return {run:this.status(actual),archive,detailsUnavailable:'HISTORY_EXPIRED',replayAvailable:false,agents:[],events:[],attempts:[],verificationFailures:archive.checks,isolations:[],limitWaitCount:0,result:{text:JSON.stringify(archive),truncated:false},scriptPath:archive.scriptPath};return this.store.withRetentionRead(()=>this.inspectDetails(id,includeSource,resultOffset));}
 private async inspectDetails(id:string,includeSource=false,resultOffset=0){const actual=this.resolve(id);const waits=pendingLimitWaits(this.store,actual);const bounded=(value:unknown,offset=0)=>{const text=typeof value==='string'?value:canonical(value),end=offset+16384,truncated=offset>0||text.length>end;return {text:text.slice(offset,end),truncated,...(truncated?{offset,total:text.length,...(text.length>end?{nextOffset:end}:{})}:{})};};const read=async(ref:{blob:string;bytes:number}|null,offset=0)=>ref?bounded(await this.store.readArtifact({hash:ref.blob,bytes:ref.bytes}),offset):null;const delivery=this.store.db.query('SELECT blob,bytes FROM completion_deliveries WHERE run_id=?').get(actual) as {blob:string;bytes:number}|null;
  // Later result pages carry only the page: agents, events and attempts are identical to the first page, and repeating
  // them made each page about three times its size in the caller's context.
  if(resultOffset>0)return {run:this.status(actual),result:await read(delivery,resultOffset),...(includeSource?{source:this.source(actual).source}:{})};
  return this.firstInspectPage(actual,includeSource,waits,read,delivery);}
 /** First inspect page: full run detail with the first result page. */
 private async firstInspectPage(actual:string,includeSource:boolean,waits:ReturnType<typeof pendingLimitWaits>,read:(ref:{blob:string;bytes:number}|null,offset?:number)=>Promise<{text:string;truncated:boolean;offset?:number;total?:number;nextOffset?:number}|null>,delivery:{blob:string;bytes:number}|null){
  const agents=await Promise.all(this.store.calls(actual).map(async call=>{const spec=object(parseJSON(call.spec));const stallRestarts=(this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AgentStalled' AND json_extract(payload,'$.ordinal')=? ORDER BY seq").all(actual,call.ordinal) as {payload:string}[]).map(e=>JSON.parse(e.payload));const attempt=(this.store.db.query('SELECT COUNT(*) AS n FROM attempts WHERE run_id=? AND ordinal=?').get(actual,call.ordinal) as {n:number}).n;return {agentId:'agent-'+call.ordinal,label:spec.label,state:call.state,attempt,stallRestarts,limitWait:waits.find(w=>w.attemptId===call.attempt_id)??null,result:await read(call.blob?{blob:call.blob,bytes:call.bytes!}:null)};}));return {limitWaitCount:limitWaits(this.store,actual).length,verificationFailures:storedVerification(this.store,actual),problemReports:storedProblems(this.store,actual),isolations:isolations(this.store,actual),run:this.status(actual),agents,result:await read(delivery),scriptPath:this.source(actual).scriptPath,...(includeSource?{source:this.source(actual).source}:{}),events:this.store.db.query('SELECT seq,type,payload FROM run_events WHERE run_id=? ORDER BY seq').all(actual),attempts:this.store.db.query('SELECT * FROM attempts WHERE run_id=? ORDER BY native_start_seq').all(actual)};}
 source(id:string,revision?:number){const rev=this.revision(id,revision);assertReplayAvailable(this.store,rev.proposal_id);const snapshot=parseJSON(this.store.get(rev.proposal_id).snapshot) as unknown as Snapshot;return {id,revision:rev.revision,identity:rev.identity,source:snapshot.source,scriptPath:snapshot.scriptPath??null};}
 async wake(){for(const id of this.tasks.keys())await this.refreshInspection(id);}
 pause(id:string){const c=this.controllers.get(id);if(!c)throw Error('RUN_NOT_ACTIVE');c.pause(id);return {requested:'pause',state:this.store.head(id).state,warning:'Active tools may finish. Pausing does not undo changes.'};}
 stop(id:string){const actual=this.resolve(id),state=this.store.head(actual).state;if(['succeeded','failed','stopped','superseded'].includes(state))throw Error('RUN_NOT_ACTIVE');this.requestStop(actual,'operator');if(this.store.head(actual).state==='stopped')void this.reportRoadmap(actual);return {requested:'stop',state:this.store.head(actual).state,warning:'Stopping does not undo changes. Some actions may already have completed; their outcome may be unknown.'};}
 private stopRequested(id:string){return this.desired.get(id)==='stop'||this.store.head(id).state==='stopping';}
 private requestStop(id:string,phase:string){this.desired.set(id,'stop');const calls=this.store.calls(id),run=this.store.head(id);const noDispatch=calls.length===run.calls&&calls.every(call=>call.state==='prepared')&&!this.store.db.query("SELECT 1 FROM attempts WHERE run_id=? AND state!='prepared' LIMIT 1").get(id);const active=this.tasks.has(id);this.store.transaction(()=>{this.store.event(id,'ControlRequested',{action:'stop',phase});if(!active&&noDispatch){this.store.db.query('DELETE FROM workflow_approvals WHERE run_id=?').run(id);for(const call of calls){this.store.db.query('UPDATE host_calls SET state=? WHERE run_id=? AND ordinal=?').run('cancelled',id,call.ordinal);this.store.db.query('UPDATE attempts SET state=? WHERE id=?').run('cancelled',call.attempt_id);}this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('stopped',id);this.store.event(id,'ControlSettled',{action:'stop',proof:'no-dispatch-intents'});}else this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('stopping',id);});const controller=this.controllers.get(id);if(controller){try{controller.stop(id);}catch(error){if(!String(error).includes('RUN_NOT_ACTIVE'))throw error;}}if(!active&&!noDispatch)this.background(id);}
 isActive(id:string){return this.tasks.has(id);}
 resume(id:string){this.assertRoadmapProgression(id);const state=this.store.head(id).state;if(this.tasks.has(id)&&['paused','running','recovering'].includes(state))return {requested:'resume',state:'requested'};if(state!=='paused')throw Error('RESUME_REQUIRES_PAUSED');this.store.transaction(()=>this.store.event(id,'ControlRequested',{action:'resume'}));this.background(id);return {requested:'resume',state:'requested'};}
 private assertRoadmapProgression(id:string){const roadmaps=new RoadmapStore(this.store,true),binding=roadmaps.binding(this.stableId(id));if(binding)assertProgression(roadmaps.get(binding.roadmapId),binding);}
 private resumeRecovered(id:string,move?:{from:string;to:string}){const count=this.restartCount(id);if(!move&&count>=32){this.store.transaction(()=>{this.store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(id);this.store.event(id,'RunSettled',{state:'failed',error:'RESTART_CRASH_LOOP: exceeded 32 automatic reconstructions'});});return;}this.store.transaction(()=>this.store.event(id,move?'HostMigrated':'AutoResumed',move??{count:count+1,message:'Restart recovery requested'}));if(!move)this.restarting.add(id);this.background(id);}
 async migrateHost(from:Context,select:(workspace:string)=>Context){
  const ids=[...new Set([...[...this.adapters].filter(([,adapter])=>adapter.host===from).map(([id])=>id),...[...this.binding].filter(([,host])=>host===from).map(([id])=>id)])];
  for(const id of ids){this.migrating.add(id);this.store.transaction(()=>{if(['awaiting_approval','running','recovering'].includes(this.store.head(id).state))this.store.db.query("UPDATE runs SET state='recovering' WHERE id=?").run(id);});this.controllers.get(id)?.suspend(id);this.adapters.get(id)?.suspend?.();}
  await Promise.allSettled(ids.map(id=>this.tasks.get(id)));
  // Never throw: the caller must still release project ownership. Several directories of one project can unload at the
  // same time, so the last live host may be gone by now. Such runs stay recovering for resumeUnowned or restart recovery.
  for(const id of ids){this.migrating.delete(id);if(this.shutting)continue;const state=this.store.head(id).state;if(!['running','recovering','awaiting_approval','pausing','stopping'].includes(state))continue;
   let to:Context;try{to=select(String(this.store.head(id).workspace));}catch{continue;}
   try{this.resumeRecovered(id,{from:from.location.directory,to:to.location.directory});}catch{/* Another task already drives it. */}}
 }
 /** Resume approved active runs that no task drives, for example after a location handover found no live host. */
 resumeUnowned(){const resumed:string[]=[];if(this.shutting)return resumed;this.store.assertOwner();for(const row of this.runs()){const actual=row.physicalId;if(this.tasks.has(actual)||this.migrating.has(actual)||this.binding.has(actual))continue;if(['running','recovering','awaiting_approval'].includes(row.state)&&this.store.db.query('SELECT 1 FROM workflow_approvals WHERE run_id=?').get(actual)){this.resumeRecovered(actual);resumed.push(actual);}else if(['pausing','stopping'].includes(row.state)){this.restarting.add(actual);this.background(actual);resumed.push(actual);}}return resumed;}
 /** `reconcileRoadmaps` first records roadmap outcomes that settled while no service ran, so a resent completion
  * carries any rejection notice; in the background this keeps a large history from delaying plugin setup. */
 async reconnect(options:{background?:boolean;reconcileRoadmaps?:boolean}={}){this.resumeUnowned();const redelivery=(options.reconcileRoadmaps?this.reconcileRoadmaps().catch(()=>{/* retried on the next start */}):Promise.resolve()).then(()=>this.redeliverPending());if(options.background){this.redelivery=redelivery;return;}await redelivery;}
 /** Settled once pending completion deliveries from before a restart were retried; shutdown never waits for it. */
 redelivery:Promise<void>=Promise.resolve();
 /** Re-sends completions not yet accepted. Host prompts may not settle while plugin setup is still running
  * (OpenCode 2.4 holds them until the location finishes booting), so plugin setup runs this in the background. */
 private async redeliverPending(){const pending=this.store.db.query("SELECT run_id FROM completion_deliveries WHERE state!='accepted'").all() as {run_id:string}[];for(const row of pending){if(this.shutting)return;try{const origin=String(this.store.head(row.run_id).origin);await this.deliverCompletion(new Controller(this.store,unavailable),row.run_id,origin);}catch(error){if(this.shutting)return;this.store.transaction(()=>this.store.event(row.run_id,'NotificationUncertain',{message:String(error)}));}}}
 /** Reconnect restores only missing digest files; existing ones were written when their run settled.
  * Re-rendering every terminal run (with Git calls) on each start made a restart loop much worse. */
 regenerateDigests(){if(!this.store.digests)return;const present=existingDigests(this.store);for(const row of this.runs())if(!present.has('run-'+row.id+'.md'))scheduleRunDigest(this.store,row.physicalId);}
 /** Only runs bound to a roadmap can report to one, so the others are skipped without reading their history. */
 async reconcileRoadmaps(){if(!this.store.roadmaps)return;const bound=new Set((this.store.db.query('SELECT run_id FROM roadmap_runs').all() as {run_id:string}[]).map(r=>r.run_id));if(!bound.size)return;for(const row of this.runs()){if(this.shutting)return;if(!bound.has(row.id))continue;try{await this.observeRoadmap(row.physicalId);}catch(error){this.store.transaction(()=>this.store.event(row.physicalId,'RoadmapReportingFailed',{message:String(error)}));}}}
 async wait(id:string){await this.tasks.get(id);}
 suspend(){if(this.catalogTimer)clearTimeout(this.catalogTimer);this.retentionScheduler?.stop();this.shutting=true;for(const id of this.tasks.keys()){this.controllers.get(id)?.suspend(id);this.adapters.get(id)?.suspend?.();}}
 private async shutdown(message='Suspended by shutdown'){if(this.catalogTimer)clearTimeout(this.catalogTimer);await this.retentionScheduler?.close();this.shutting=true;for(const id of this.tasks.keys()){this.store.transaction(()=>{const state=this.store.head(id).state;if(['awaiting_approval','running','recovering'].includes(state)){this.store.db.query("UPDATE runs SET state='recovering' WHERE id=?").run(id);this.store.event(id,'ShutdownSuspended',{message,attempts:this.store.calls(id).filter(c=>!c.blob).map(c=>({attemptId:c.attempt_id,sessionId:c.session_id,state:c.state}))});}});this.controllers.get(id)?.suspend(id);this.adapters.get(id)?.suspend?.();}await Promise.allSettled(this.tasks.values());}
 async close(){await this.shutdown();this.store.release();this.store.close();}
 /** Hands the project to a newer plugin version in this process: every task stops driving its run (native sessions keep
  * running) and ownership is released, but the connection stays open for this version's readers. Returns the runs it drove. */
 /** Runs a task drives now. */
 activeRuns(){return [...this.tasks.keys()];}
 async retire(){
  // Suspend first without writes, so no task keeps driving even if recording the suspension fails.
  this.suspend();try{await this.shutdown('Suspended for a plugin update');}finally{await Promise.allSettled(this.tasks.values());}
  // A completion resend in flight keeps the run's process-wide delivery lock, so the successor's resend waits for it.
  this.store.release();
 }
 /** Runs that a previous plugin version in this process drove until it handed the project over. Their native sessions
  * kept running, so this is a migration like HostMigrated, not a restart: no restart count and no restart continuation. */
 adoptHandedOver(ids:string[],from:string,to:string){
  const adopted:string[]=[];if(this.shutting)return adopted;this.store.assertOwner();
  for(const id of ids){if(this.tasks.has(id))continue;let state:string;try{state=this.store.head(id).state;}catch{continue;}
   if(!['running','recovering','awaiting_approval','pausing','stopping'].includes(state))continue;
   this.store.transaction(()=>this.store.event(id,'ServiceHandedOver',{from,to}));this.background(id);adopted.push(id);}
  return adopted;
 }
}
