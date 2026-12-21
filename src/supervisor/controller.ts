import {randomUUID} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {RoadmapStore} from '../roadmap/store';
import {assertProgression,progressionError} from '../roadmap/progression';
import {canonical,parseJSON,object,type JSONValue} from '../contracts/json';
import {effectiveLimits,outcome,type AgentSpec,type Outcome} from '../contracts/v1';
import {assertSchema} from '../contracts/schema';
import {validateSource} from '../contracts/source';
import {stripMeta} from '../library/meta';
import {run,AdmissionDeferred,CATALOG_PAGE_BASE,type Adapter,type Attempt,type RunResult} from '../runtime/runner';
import {Store,hash,type CallRow} from '../storage/store';
import {Admission} from './admission';
import {CpuBudget} from './cpu';
import {RecoveryLedger} from './cleanup';
import {withDeliveryLock} from './delivery-lock';
import {RestartableAttempt} from '../control/restart';
import {settleStop} from './stop';
import {CreationNotStarted} from '../runtime/creation';
import {resetNotCreated} from './not-created';
import {runDigest,rememberDelivery,completionText,scheduleRunDigest} from '../storage/digests';
import {failingChecks,promptNotice,resultPreview} from '../storage/completion';
import {recordVerification,storedVerification} from '../storage/verification';
import {problemNotice,storedProblems} from '../storage/problems';
import {roadmapCheckpoint,roadmapRejection,unrecordable} from '../roadmap/checkpoint';
import {completionVerification} from '../roadmap/completion';
import {limitWaits,pendingLimitWaits} from './limit-waits';
import {validateLimitOptions} from '../host/limits';
import {NATIVE_INPUT_HISTORY_UNAVAILABLE} from '../host/transcript';
export interface Snapshot {source:string;scriptPath?:string;resumeFromRunId?:string;args:JSONValue;argsSchema?:unknown;project:string;workspace:string;origin:string;policy:JSONValue;limits:ReturnType<typeof effectiveLimits>;models:JSONValue;baseline:JSONValue;apiVersion:1}
import {persistRunScript} from '../library/run-scripts';
import {storeWorkflowSources,loadWorkflows,compactPolicy,runIdentity} from '../storage/workflow-sources';
export interface Prepared {runId:string;ordinal:number;attemptId:string;sessionId:string;inputId:string;epoch:number;spec:AgentSpec}
export type Reconciliation={status:'completed'|'failed';value:Outcome}|{status:'running';attempt:Attempt}|{status:'rerun-read-only';reason:string}|{status:'unknown'};
export interface DurableAdapter {create(prepared:Prepared,signal:AbortSignal):Promise<Attempt>;reconcile(prepared:Prepared):Promise<Reconciliation>;continueLimit?(prepared:Prepared,entry:{id:string;text:string}):Promise<Attempt>;interruptPrepared?(prepared:Prepared):Promise<'confirmed'|'unknown'>;releaseTranscript?(sessionID:string):void}
export interface Delivery {send(id:string,value:unknown):Promise<void>;inspect(id:string):Promise<'accepted'|'absent'|'unknown'>}
export type Fault=(point:string)=>void;
type Control={abort:AbortController;pause:boolean;stop?:boolean;pauseQueued?:()=>void;interruptionFailure?:string};

const admissions=new WeakMap<Store,Admission>();
const activeRuns=new WeakMap<Store,Set<string>>();
function writerRole(snapshot:Snapshot,role:string){const policy=object(snapshot.policy),roles=object(policy.roles??{});return role==='writer'||(roles[role] as {base?:string}|undefined)?.base==='writer'||(!Object.hasOwn(roles,role)&&(policy.hostAgentNames as string[]|undefined)?.includes(role)===true);}
export class Controller {
 private controls=new Map<string,Control>();
 private workflowAdmissions=new Map<string,'queued'|'running'>();
 admissionState(id:string){const control=this.controls.get(id);return !control||control.pause||control.stop||control.abort.signal.aborted||this.suspended.has(id)?null:this.workflowAdmissions.get(id)??null;}
 private admission:Admission;
 private suspended=new Set<string>();
 suspend(id:string){this.suspended.add(id);this.controls.get(id)?.abort.abort('shutdown');}
 private assertAwake(id:string){if(this.suspended.has(id))throw Error('SERVICE_SUSPENDED');}
 private assertProgress(id:string){const roadmaps=new RoadmapStore(this.store,true),binding=roadmaps.binding(id);if(binding)assertProgression(roadmaps.get(binding.roadmapId),binding);}
 private restartables=new Map<string,{attempt:RestartableAttempt;signal:AbortSignal;row:CallRow;release?:()=>void}>();
 constructor(readonly store:Store,readonly adapter:DurableAdapter,readonly fault:Fault=()=>{},private terminalCheckpoint?:(prepared:Prepared)=>Promise<(()=>void)|void>){let admission=admissions.get(store);if(!admission){admission=new Admission(store);admissions.set(store,admission);}this.admission=admission;if(!activeRuns.has(store))activeRuns.set(store,new Set());}
 async propose(input:Omit<Snapshot,'project'|'workspace'|'apiVersion'|'limits'>&{workspace:string;limits?:Partial<Snapshot['limits']>},parent:string|null=null):Promise<string>{
  validateSource(input.source);canonical(input.args);const workspace=await realpath(input.workspace);
   if(stripMeta(input.source)!==input.source){const {lintWorkflow}=await import('../library/lint');const lint=lintWorkflow(input.source,undefined,loadWorkflows(this.store,object(input.policy)));if(!lint.ok)throw Error('WORKFLOW_LINT: '+JSON.stringify(lint.diagnostics));}
  if(input.resumeFromRunId){const previous=this.store.head(input.resumeFromRunId);if(previous.origin!==input.origin||previous.workspace!==workspace)throw Error('RESUME_ORIGIN_MISMATCH');}
  // A saved-workflow catalog is stored once per store by content; the snapshot keeps only verified references.
  // Inline catalogs and relaunched references alike are stored as references; identity hashes the expanded form.
  const {policy,catalog}=compactPolicy(this.store,input.policy);
  const snapshot:Snapshot={...input,policy,project:this.store.project,workspace,limits:effectiveLimits(input.limits),apiVersion:1};
  const id=randomUUID();snapshot.scriptPath=await persistRunScript(typeof object(input.policy).runScriptsDirectory==='string'?String(object(input.policy).runScriptsDirectory):this.store.root+'/runs',id,typeof object(input.policy).title==='string'?String(object(input.policy).title):'workflow',input.source);const identity=runIdentity(this.store,snapshot,catalog);
  this.store.transaction(()=>{storeWorkflowSources(this.store,catalog);this.store.db.query('INSERT INTO runs(id,identity,snapshot,state,parent) VALUES(?,?,?,?,?)').run(id,identity,canonical(snapshot),'awaiting_approval',parent);this.store.event(id,'RunCreated',{identity,parent});});return id;
 }
 approve(id:string,identity:string):void{
  this.store.transaction(()=>{if(this.store.head(id).identity!==identity||this.store.head(id).state!=='awaiting_approval')throw Error('APPROVAL_MISMATCH');this.store.db.query('INSERT INTO workflow_approvals VALUES(?,?)').run(id,identity);this.store.event(id,'RunAuthorized',{identity});});
 }
 private prepared(row:CallRow):Prepared{return {runId:row.run_id,ordinal:row.ordinal,attemptId:row.attempt_id,sessionId:row.session_id,inputId:row.input_id,epoch:row.owner_epoch,spec:parseJSON(row.spec) as unknown as AgentSpec};}
 private current(id:string,ordinal:number,attemptId:string,epoch:number):CallRow{
  const owner=this.store.assertOwner(),row=this.store.call(id,ordinal);if(!row||row.attempt_id!==attemptId||owner.epoch!==epoch||row.owner_epoch!==epoch)throw Error('STALE_ATTEMPT');return row;
 }
 private schedule(id:string,ordinal:number,spec:AgentSpec):void{
  const existing=this.store.call(id,ordinal),opHash=hash({op:'agent',spec});
  if(existing){if(existing.op_hash!==opHash)throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' agent call changed');return;}
  this.fault('before-intent');
  this.store.transaction(()=>{
   const state=this.store.head(id);if(state.calls>=1000||state.attempts>=1000)throw Error('AGENT_BUDGET');
   const epoch=this.store.assertOwner().epoch,attemptId=randomUUID(),sessionId='ses_'+randomUUID(),inputId='msg_'+randomUUID();
   this.store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,ordinal,opHash,canonical(spec),attemptId,sessionId,inputId,'prepared',null,null,null,epoch);
   this.store.db.query('INSERT INTO agents VALUES(?,?,?)').run(id,ordinal,'agent-'+ordinal);
   this.store.db.query('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(attemptId,id,ordinal,sessionId,inputId,'prepared',epoch,state.attempts+1);
   this.store.db.query('UPDATE runs SET calls=calls+1,attempts=attempts+1 WHERE id=?').run(id);
   this.store.event(id,'CallScheduled',{ordinal,opHash});this.store.event(id,'AttemptPrepared',{ordinal,attemptId,sessionId,inputId});
  });this.fault('after-intent');
 }
 private async persistResult(row:CallRow,raw:unknown):Promise<Outcome>{
  this.current(row.run_id,row.ordinal,row.attempt_id,row.owner_epoch);
  this.assertAwake(row.run_id);
  let value=outcome(raw);if(value.ok&&this.prepared(row).spec.outputSchema!==undefined){try{assertSchema(this.prepared(row).spec.outputSchema,value.output);}catch(e){value={ok:false,error:{code:'OUTPUT_INVALID',message:String(e),retryable:false,outcomeCertainty:'known_terminal'},usage:value.usage};}}
  let interruptionUnconfirmed=false;
  if(!value.ok&&value.error.outcomeCertainty==='unknown'){
   const error=value.error,answer=await this.adapter.interruptPrepared?.(this.prepared(row));this.assertAwake(row.run_id);this.store.transaction(()=>this.store.event(row.run_id,'AttemptUncertain',{ordinal:row.ordinal,attemptId:row.attempt_id,error,interruption:answer??'unknown',possiblyApplied:true}));
   interruptionUnconfirmed=answer!=='confirmed';if(interruptionUnconfirmed&&error.code!==NATIVE_INPUT_HISTORY_UNAVAILABLE)throw Error('INTERRUPTION_UNCONFIRMED: old session may still be writing; run failed; old session may still affect the shared workspace');
   if(![NATIVE_INPUT_HISTORY_UNAVAILABLE,'NATIVE_TOOL_OUTCOME_UNKNOWN'].includes(error.code))value={...value,error:{...error,outcomeCertainty:'known_terminal'}};
  }
  const stalls=this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AgentStalled' AND json_extract(payload,'$.ordinal')=?").all(row.run_id,row.ordinal) as {payload:string}[];
  for(const event of stalls){const previous=JSON.parse(event.payload);if(previous.attemptId===row.attempt_id||!previous.usage)continue;const usage={...value.usage};for(const key of ['inputTokens','outputTokens','cost'] as const)if(previous.usage[key]!==undefined)usage[key]=(usage[key]??0)+previous.usage[key];value={...value,usage};}
  this.fault('before-result');const ref=await this.store.artifact(row.run_id,value);this.fault('after-result-artifact');
  // Capture terminal writer contents and publish with settlement.
  const checkpoint=await this.terminalCheckpoint?.(this.prepared(row));
  const failure=interruptionUnconfirmed?'INTERRUPTION_UNCONFIRMED: '+NATIVE_INPUT_HISTORY_UNAVAILABLE+'; old session may still affect the shared workspace':undefined;
  this.store.transaction(()=>{
   this.assertAwake(row.run_id);
   const current=this.current(row.run_id,row.ordinal,row.attempt_id,row.owner_epoch);
   if(current.blob){if(current.blob!==ref.hash)throw Error('CONTRADICTORY_RESULT');return;}
   checkpoint?.();
   this.store.reference(row.run_id,ref);this.store.db.query('UPDATE host_calls SET state=?,blob=?,bytes=? WHERE run_id=? AND ordinal=?').run('settled',ref.hash,ref.bytes,row.run_id,row.ordinal);
   this.store.db.query('UPDATE attempts SET state=? WHERE id=?').run('settled',row.attempt_id);
   this.store.db.query('INSERT OR REPLACE INTO attempt_results VALUES(?,?,?,?)').run(row.attempt_id,row.run_id,ref.hash,ref.bytes);
   this.store.event(row.run_id,'AttemptSettled',{ordinal:row.ordinal,attemptId:row.attempt_id,...ref});
   recordVerification(this.store,row.run_id,value,'agent-'+row.ordinal);
   // An unreleased blob alone would be replayed as an ordinary result after a crash.
   if(failure){this.store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(row.run_id);this.store.event(row.run_id,'RunSettled',{state:'failed',error:failure});}
  });
  const control=this.controls.get(row.run_id);if(failure&&control)control.interruptionFailure=failure;
  this.adapter.releaseTranscript?.(row.session_id);this.fault('after-result');
  if(failure)throw Error(failure);
  return value;
 }
 async execute(id:string,expectedIdentity:string,baseline:JSONValue):Promise<RunResult>{
  const initial=this.store.get(id),snapshot=parseJSON(initial.snapshot) as unknown as Snapshot;
  if(initial.identity!==expectedIdentity||runIdentity(this.store,snapshot)!==expectedIdentity||hash(snapshot.baseline)!==hash(baseline))throw Error('IMMUTABLE_IDENTITY_MISMATCH');
  if(!['awaiting_approval','running','recovering','paused','pausing','stopping'].includes(initial.state))throw Error('TERMINAL_RESUME_FORBIDDEN');
  const approved=this.store.db.query('SELECT identity FROM workflow_approvals WHERE run_id=?').get(id) as {identity:string}|null;if(approved?.identity!==expectedIdentity)throw Error('APPROVAL_REQUIRED');
  if(this.controls.has(id))throw Error('RUN_ALREADY_OWNED');
  const epoch=this.store.assertOwner().epoch,history=this.store.calls(id),rejected=this.store.db.query('SELECT * FROM rejected_calls WHERE run_id=?').all(id) as {ordinal:number;release_seq:number|null;op_hash:string;message:string}[];
  const deliveries=[...history,...rejected].filter(r=>r.release_seq!==null).sort((a,b)=>a.release_seq!-b.release_seq!),releaseOrder=deliveries.map(r=>r.ordinal);
  const cpu=new CpuBudget(this.store,id,snapshot.limits.cpuMs);
  const ordinals=[...history,...rejected].map(r=>r.ordinal).sort((a,b)=>a-b);for(let i=0;i<ordinals.length;i++)if(ordinals[i]!==i+1)throw Error('HISTORY_CORRUPT');
  for(const row of history){if(row.op_hash!==hash({op:'agent',spec:parseJSON(row.spec)}))throw Error('HISTORY_CORRUPT');if(row.blob)await this.store.readArtifact({hash:row.blob,bytes:row.bytes!});}
  this.assertAwake(id);
  for(let i=0;i<deliveries.length;i++){const delivered=deliveries[i];if(delivered.release_seq!==i+1||('blob' in delivered&&!delivered.blob))throw Error('HISTORY_CORRUPT');}
  const historicalActivity=this.store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('LogRecorded','PhaseRecorded') ORDER BY seq").all(id) as {type:string;payload:string}[];let activityCursor=0,releaseCursor=0;
  const running=activeRuns.get(this.store)!;if(running.has(id))throw Error('RUN_ALREADY_OWNED');running.add(id);
  const pendingState=this.store.head(id).state;const abort=new AbortController(),control:Control={abort,pause:pendingState==='pausing',stop:pendingState==='stopping'};this.controls.set(id,control);
  this.store.transaction(()=>{
   const budget=this.store.db.query('SELECT reconstructions FROM replay_budget WHERE run_id=?').get(id) as {reconstructions:number}|null;if((budget?.reconstructions??0)>=32)throw Error('REPLAY_BUDGET');this.store.db.query('INSERT INTO replay_budget VALUES(?,1) ON CONFLICT(run_id) DO UPDATE SET reconstructions=reconstructions+1').run(id);
   this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('recovering',id);
   this.store.event(id,'ReplayStarted',{frontier:history.length,releases:releaseOrder.length});
   // A new epoch adopts persisted attempts only after ownership exclusion.
   this.store.db.query('UPDATE host_calls SET owner_epoch=? WHERE run_id=?').run(epoch,id);this.store.db.query('UPDATE attempts SET owner_epoch=? WHERE run_id=?').run(epoch,id);
  });
  const reconciled=new Map<number,Reconciliation>(),recoveredSlots=new Map<number,()=>void>();
  const recoveryLedger=new RecoveryLedger();
  if(control.stop){
   try{await settleStop(this.store,this.adapter,id);return {state:'failed',error:'STOP_RECOVERED',owned:[],trace:[],logs:[],phases:[],identity:{},peakRss:0,stderr:''};}
   finally{this.controls.delete(id);activeRuns.get(this.store)?.delete(id);}
  }
  try{for(const historical of history){const row=this.store.call(id,historical.ordinal)!;if(row.blob||row.state==='prepared')continue;
   let value=await this.adapter.reconcile(this.prepared(row));if(value.status==='running')recoveryLedger.observe(row.ordinal,value.attempt);this.current(id,row.ordinal,row.attempt_id,epoch);if(control.stop||abort.signal.aborted)throw Error('CONTROLLER_STOPPED');
   if(value.status==='rerun-read-only'&&!this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='ReadOnlyRerun' AND json_extract(payload,'$.ordinal')=?").get(id,row.ordinal)){this.store.transaction(()=>this.store.event(id,'ReadOnlyRerun',{ordinal:row.ordinal}));this.store.transaction(()=>resetNotCreated(this.store,this.prepared(row),"Interrupted read-only attempt"));this.admission.confirmTerminal(row.attempt_id);continue;}
   if(value.status==='unknown'||value.status==='rerun-read-only')value={status:'failed',value:{ok:false,error:{code:'OUTCOME_UNKNOWN',message:'Interrupted attempt could not continue',retryable:false,outcomeCertainty:'unknown'},usage:null}};
   if(value.status==='running'){const release=this.admission.adopt(id,row.attempt_id);recoveredSlots.set(row.ordinal,release);recoveryLedger.adopted(row.ordinal,release);}
   else {if(outcome(value.value).ok!==(value.status==='completed'))throw Error('RECONCILIATION_CONTRADICTION');if(control.pause)await this.persistResult(row,value.value);if(value.value.ok||value.value.error.outcomeCertainty!=='unknown')this.admission.confirmTerminal(row.attempt_id);}
   reconciled.set(row.ordinal,value);
  }}catch(error){const unknown=this.suspended.has(id)?false:await recoveryLedger.cleanup();this.controls.delete(id);activeRuns.get(this.store)?.delete(id);if(this.suspended.has(id))throw error;this.store.transaction(()=>{this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('failed',id);this.store.event(id,'ReconciliationBlocked',{message:String(error)+(unknown?'; interruption unconfirmed: old session may still be active':'')});});throw error;}
  const assertAdmission=()=>{this.store.assertOwner();if(this.store.assertOwner().epoch!==epoch)throw Error('STALE_OWNER');if(control.interruptionFailure)throw Error(control.interruptionFailure);if(control.stop||abort.signal.aborted)throw Error('CONTROLLER_STOPPED');};
  const assertProgress=()=>this.assertProgress(id);
  const gateError=progressionError;
  // A progression rejection pauses new work; already-dispatched effects must settle first.
  const drainRecovered=async()=>{for(const [ordinal,value] of reconciled){if(this.store.call(id,ordinal)?.blob)continue;if(value.status==='unknown'||value.status==='rerun-read-only')continue;const raw=value.status==='running'?await value.attempt.result:value.value;assertAdmission();await this.persistResult(this.store.call(id,ordinal)!,raw);recoveredSlots.get(ordinal)?.();recoveryLedger.transfer(ordinal);recoveredSlots.delete(ordinal);}};
  const resumed=new Map<number,Outcome>();let prefix=true;
  if(snapshot.resumeFromRunId){const previous=this.store.head(snapshot.resumeFromRunId),prior=previous;if(prior.origin!==snapshot.origin||prior.workspace!==snapshot.workspace)throw Error('RESUME_ORIGIN_MISMATCH');for(const call of this.store.calls(previous.id)){if(call.state!=='settled'||!call.blob)break;const value=outcome(await this.store.readArtifact({hash:call.blob,bytes:call.bytes!}));if(!value.ok)break;resumed.set(call.ordinal,value);}}
  const resumedCalls=snapshot.resumeFromRunId?this.store.calls(snapshot.resumeFromRunId):[];
  const cached=new Map<number,Outcome>();
  const wrapper:Adapter={create:async(spec,agentId,signal)=>{
   assertAdmission();const ordinal=Number(agentId.slice(6));let row=this.store.call(id,ordinal);if(!row)throw Error('MISSING_INTENT');
   if(row.op_hash!==hash({op:'agent',spec}))throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' agent call changed');
   let releaseSlot:(()=>void)|undefined;
   if(row.blob){const value=outcome(await this.store.readArtifact({hash:row.blob,bytes:row.bytes!}));if(value.ok&&spec.outputSchema!==undefined)assertSchema(spec.outputSchema,value.output);return {result:Promise.resolve(value),async interrupt(){return 'confirmed';}};}
   if(cached.has(ordinal)){const value=await this.persistResult(row,cached.get(ordinal)!);this.store.transaction(()=>{this.store.event(id,'CallReplayed',{ordinal,from:snapshot.resumeFromRunId!});if(spec.isolation)this.store.db.query('INSERT OR IGNORE INTO agent_worktrees SELECT ?,ordinal,payload FROM agent_worktrees WHERE run_id=? AND ordinal=?').run(id,snapshot.resumeFromRunId!,ordinal);});return {result:Promise.resolve(value),async interrupt(){return 'confirmed';}};}
   const prepared=this.prepared(row);let attempt:Attempt;
   if(history.some(r=>r.ordinal===ordinal)&&row.state!=='prepared'){
    this.fault('before-reconcile');const reconciliation=reconciled.get(ordinal);if(!reconciliation)throw Error('RECONCILIATION_MISSING');this.current(id,ordinal,row.attempt_id,epoch);
    if(reconciliation.status==='unknown')throw Error('RECONCILIATION_UNKNOWN');
    if(reconciliation.status==='completed'||reconciliation.status==='failed'){const verified=outcome(reconciliation.value);if(verified.ok!==(reconciliation.status==='completed'))throw Error('RECONCILIATION_CONTRADICTION');const value=await this.persistResult(row,verified);return {result:Promise.resolve(value),async interrupt(){return 'confirmed';}};}
    if(reconciliation.status!=='running')throw Error('RECONCILIATION_INVALID');attempt=reconciliation.attempt;
    releaseSlot=recoveredSlots.get(ordinal);
    recoveryLedger.transfer(ordinal);recoveredSlots.delete(ordinal);
   }else{
    if(!spec.isolation&&spec.workspace&&spec.workspace!==snapshot.workspace)throw Error('WORKSPACE_UNAPPROVED');
    do{
     while(pendingLimitWaits(this.store,id).length){this.assertAwake(id);if(control.pause)throw new AdmissionDeferred();assertAdmission();await Bun.sleep(500);}
     releaseSlot=await this.admission.enter(id,row.attempt_id,signal);
     if(!pendingLimitWaits(this.store,id).length)break;releaseSlot();
    }while(pendingLimitWaits(this.store,id).length);
    if(control.pause){releaseSlot();throw new AdmissionDeferred();}assertAdmission();try{assertProgress();}catch(error){releaseSlot();throw error;}
    this.store.transaction(()=>{
     this.current(id,ordinal,row!.attempt_id,epoch);
     this.store.db.query('UPDATE host_calls SET state=? WHERE run_id=? AND ordinal=?').run('dispatching',id,ordinal);
     this.store.event(id,'InputAccepted',{ordinal,attemptId:row!.attempt_id,inputId:row!.input_id});
    });this.fault('before-dispatch');try{attempt=await this.adapter.create(prepared,signal);}catch(error){const value=await this.persistResult(row,{ok:false,error:{code:'CREATE_UNKNOWN',message:String(error),retryable:false,outcomeCertainty:'unknown'},usage:null});releaseSlot?.();return {result:Promise.resolve(value),async interrupt(){return 'confirmed';}};}this.fault('after-dispatch');
   }
   let captured=row;
   const observeStalls=(initial:Attempt):Attempt=>{
    let current=initial;
    const result=(async()=>{
     let raw=await current.result;
     while(!raw.ok&&['AGENT_STALLED','PROVIDER_LIMIT'].includes(raw.error.code)){
      if(raw.error.code==='PROVIDER_LIMIT'&&raw.error.limit){
       const limit=raw.error.limit,options=validateLimitOptions(object(snapshot.policy).limitWaits,object(snapshot.policy).limitHorizonMs);
       let wait=pendingLimitWaits(this.store,id).find(w=>w.attemptId===captured.attempt_id);
       if(!wait){const count=limitWaits(this.store,id).length;if(count>=options.limitWaits||limit.resetAt-Date.now()>options.limitHorizonMs)return {...raw,error:{...raw.error,message:'usage limit: '+limit.provider+'/'+limit.model+': '+limit.message}};
        wait={ordinal,attemptId:captured.attempt_id,waitNumber:count+1,reason:limit.message,provider:limit.provider,model:limit.model,resetAt:limit.resetAt};
        this.store.transaction(()=>{this.current(id,ordinal,captured.attempt_id,epoch);this.store.event(id,'LimitWait',wait!);});scheduleRunDigest(this.store,id);
       }
       while(Date.now()<wait.resetAt+3000){this.assertAwake(id);if(control.stop||signal.aborted)return raw;if(control.pause)throw new AdmissionDeferred();await Bun.sleep(Math.min(500,Math.max(1,wait.resetAt+3000-Date.now())));}
       this.assertAwake(id);if(control.stop||signal.aborted)return raw;if(control.pause)throw new AdmissionDeferred();assertProgress();
       const entry={id:'msg_'+hash({attempt:captured.attempt_id,limit:wait.waitNumber}).slice(0,32),text:'The previous turn stopped because the model provider hit a usage or rate limit. The limit has reset. Inspect the current state of the files and continue the original task, returning the required output.'};
       this.store.transaction(()=>{this.current(id,ordinal,captured.attempt_id,epoch);this.store.event(id,'LimitContinuation',{attemptId:captured.attempt_id,waitNumber:wait!.waitNumber,...entry});});
       if(!this.adapter.continueLimit)throw Error('LIMIT_CONTINUATION_UNAVAILABLE');current=await this.adapter.continueLimit(this.prepared(captured),entry);raw=await current.result;continue;
      }
      this.assertAwake(id);
      if(control.stop||control.pause||signal.aborted) return raw;
      const count=(this.store.db.query("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AgentStalled' AND json_extract(payload,'$.ordinal')=?").get(id,ordinal) as {n:number}).n;
      const reason=raw.error.message;
      await Promise.race([current.interrupt().catch(()=>'unknown'),Bun.sleep(5000)]);
      this.assertAwake(id);
      if(control.stop||control.pause||signal.aborted)return raw;assertProgress();
      this.store.transaction(()=>{
       this.current(id,ordinal,captured.attempt_id,epoch);
       this.store.event(id,'AgentStalled',{ordinal,attemptId:captured.attempt_id,attempt:count+1,reason,usage:raw.usage});
       if(count<5)resetNotCreated(this.store,this.prepared(captured),reason,'stalled');
      });
      if(count>=5)return {...raw,error:{...raw.error,message:'agent stalled on all 6 attempts: '+reason}};
      this.adapter.releaseTranscript?.(captured.session_id);captured=this.store.call(id,ordinal)!;
      this.store.transaction(()=>{this.store.db.query("UPDATE host_calls SET state='dispatching' WHERE run_id=? AND ordinal=?").run(id,ordinal);this.store.event(id,'InputAccepted',{ordinal,attemptId:captured.attempt_id,inputId:captured.input_id});});
      current=await this.adapter.create(this.prepared(captured),signal);
      raw=await current.result;
     }
     return raw;
    })().catch(error=>{if(error instanceof AdmissionDeferred)releaseSlot?.();throw error;});
    return {result,interrupt:()=>current.interrupt()};
   };
   attempt=observeStalls(attempt);
   const commit=async(raw:Outcome)=>{this.assertAwake(id);if(!raw.ok&&raw.error.outcomeCertainty==='unknown'&&![NATIVE_INPUT_HISTORY_UNAVAILABLE,'NATIVE_TOOL_OUTCOME_UNKNOWN'].includes(raw.error.code)){const reconciliation=await this.adapter.reconcile(this.prepared(captured));this.assertAwake(id);if(reconciliation.status==='rerun-read-only'&&!this.store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type='ReadOnlyRerun' AND json_extract(payload,'$.ordinal')=?").get(id,ordinal)){assertProgress();this.store.transaction(()=>{this.assertAwake(id);this.store.event(id,'ReadOnlyRerun',{ordinal,attemptId:captured.attempt_id});resetNotCreated(this.store,this.prepared(captured),reconciliation.reason);});captured=this.store.call(id,ordinal)!;this.store.transaction(()=>this.store.db.query("UPDATE host_calls SET state='dispatching' WHERE run_id=? AND ordinal=?").run(id,ordinal));assertProgress();try{const retry=await this.adapter.create(this.prepared(captured),signal);raw=await retry.result;}catch(error){raw={ok:false,error:{code:'READ_ONLY_RETRY_FAILED',message:String(error),retryable:false,outcomeCertainty:'unknown'},usage:null};}}}const value=await this.persistResult(captured,raw);releaseSlot?.();return value;};
   const managed=new RestartableAttempt(attempt,commit);this.restartables.set(id+':'+ordinal,{attempt:managed,signal,row:captured,release:releaseSlot});
   this.fault('after-attempt-bound');
   return {result:managed.result,interrupt:async()=>{
    const answer=await managed.interrupt();if(answer==='confirmed')releaseSlot?.();
    let released:string|undefined;this.store.transaction(()=>{const current=this.store.call(id,ordinal);if(!current)throw Error('STALE_ATTEMPT');this.current(id,ordinal,current.attempt_id,epoch);if(current.blob)return;this.store.db.query('UPDATE host_calls SET state=? WHERE run_id=? AND ordinal=?').run(answer==='confirmed'?'cancelled':'unknown',id,ordinal);this.store.event(id,'ControlSettled',{ordinal,answer});if(answer==='confirmed')released=current.session_id;});if(released)this.adapter.releaseTranscript?.(released);return answer;
   }};
  }};
  let result:RunResult;
  try{
   const rejectedCall=(ordinal:number,spec:unknown,message:string)=>{prefix=false;return this.store.transaction(()=>{const opHash=hash({op:'agent',spec}),old=this.store.db.query('SELECT * FROM rejected_calls WHERE run_id=? AND ordinal=?').get(id,ordinal) as {op_hash:string;message:string}|null;if(old){if(old.op_hash!==opHash||old.message!==message)throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' rejected call changed');return;}if(this.store.call(id,ordinal))throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' agent call became invalid');this.store.db.query('INSERT INTO rejected_calls VALUES(?,?,?,?,NULL)').run(id,ordinal,opHash,message);this.store.event(id,'CallRejected',{ordinal,opHash,message});});};
   if(object(snapshot.policy).argsPresent===false)snapshot.args=undefined as unknown as JSONValue;
   let queuedPause:Promise<void>|undefined;
   const pauseQueued=()=>{
    const pending=[...reconciled].filter(([ordinal,value])=>!this.store.call(id,ordinal)?.blob&&(value.status==='completed'||value.status==='failed'||recoveredSlots.has(ordinal)));if(!pending.length){abort.abort();return;}
    // Recovered agents already own capacity: drain them durably before cancelling the VM wait.
    queuedPause??=Promise.all(pending.map(async([ordinal,reconciliation])=>{if(reconciliation.status==='unknown'||reconciliation.status==='rerun-read-only')throw Error('RECONCILIATION_INVALID');const raw=reconciliation.status==='running'?await reconciliation.attempt.result:reconciliation.value;assertAdmission();await this.persistResult(this.store.call(id,ordinal)!,raw);if(reconciliation.status==='running'){recoveredSlots.get(ordinal)?.();recoveryLedger.transfer(ordinal);recoveredSlots.delete(ordinal);}})).then(()=>abort.abort(),error=>abort.abort(error));
   };
   control.pauseQueued=pauseQueued;
   const workflowAdmission=(state:'queued'|'running')=>{if(state==='running'){assertAdmission();assertProgress();}this.workflowAdmissions.set(id,state);if(state==='queued'&&control.pause)pauseQueued();};
   result=await run(snapshot.source,wrapper,{runId:id,scriptDirectories:object(snapshot.policy).scriptDirectories as string[]|undefined,args:snapshot.args,budget:object(snapshot.policy).budget as number|undefined,workflows:loadWorkflows(this.store,object(snapshot.policy)),policy:s=>{if(Object.keys(object(snapshot.models)).length&&!Object.hasOwn(object(snapshot.models),s.role))throw Error('AGENT_TYPE_INVALID: '+s.role+'. Valid roles: '+Object.keys(object(snapshot.models)).join(', '));},argsSchema:snapshot.argsSchema,limits:snapshot.limits,journal:{workflowAdmission,rejectedCall,cpuGrant:replyId=>cpu.grant(history.length+rejected.length>0&&(replyId===null||replyId>CATALOG_PAGE_BASE||releaseOrder.includes(replyId))?'replay':'live'),cpuSettled:spent=>cpu.settle(spent),signal:abort.signal,paused:()=>control.pause,quiescent:pauseQueued,releaseOrder,assertAdmission,beforeCall:(ordinal,spec)=>{this.schedule(id,ordinal,spec);if(prefix&&resumed.has(ordinal)&&resumedCalls.find(c=>c.ordinal===ordinal)?.op_hash===hash({op:'agent',spec}))cached.set(ordinal,resumed.get(ordinal)!);else prefix=false;},activity:(type,value)=>{
    const eventType=type==='log'?'LogRecorded':'PhaseRecorded',old=historicalActivity[activityCursor++];if(old){if(old.type!==eventType||old.payload!==canonical(value))throw Error('REPLAY_DIVERGED: ordinal '+(releaseOrder[releaseCursor]??history.length+1)+' activity changed');return;}
    this.store.transaction(()=>this.store.event(id,eventType,value));
   },beforeRelease:(ordinal,value)=>{
    assertAdmission();this.fault('before-release');
    this.store.transaction(()=>{
     const invalid=this.store.db.query('SELECT * FROM rejected_calls WHERE run_id=? AND ordinal=?').get(id,ordinal) as {message:string}|null;if(invalid){if(canonical(value)!==canonical({message:invalid.message}))throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' rejection changed');if(releaseCursor<releaseOrder.length){if(releaseOrder[releaseCursor++]!==ordinal)throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' release order changed');return;}const seq=(this.store.db.query('SELECT COALESCE(MAX(n),0)+1 AS n FROM (SELECT release_seq AS n FROM host_calls WHERE run_id=? UNION ALL SELECT release_seq AS n FROM rejected_calls WHERE run_id=?)').get(id,id) as {n:number}).n;this.store.db.query('UPDATE rejected_calls SET release_seq=? WHERE run_id=? AND ordinal=?').run(seq,id,ordinal);this.store.event(id,'ResultReleased',{releaseSeq:seq,ordinal,rejected:true});return;}
     const row=this.store.call(id,ordinal);if(!row?.blob)throw Error('MISSING_DURABLE_RESULT');const raw=object(value),{agentId:_logical,...terminal}=raw;
     if(hash(terminal)!==row.blob)throw Error('HISTORY_CORRUPT');
     if(releaseCursor<releaseOrder.length){if(releaseOrder[releaseCursor++]!==ordinal)throw Error('REPLAY_DIVERGED: ordinal '+ordinal+' release order changed');return;}
     const seq=(this.store.db.query('SELECT COALESCE(MAX(n),0)+1 AS n FROM (SELECT release_seq AS n FROM host_calls WHERE run_id=? UNION ALL SELECT release_seq AS n FROM rejected_calls WHERE run_id=?)').get(id,id) as {n:number}).n;
     this.store.db.query('UPDATE host_calls SET release_seq=? WHERE run_id=? AND ordinal=?').run(seq,id,ordinal);this.store.event(id,'ResultReleased',{releaseSeq:seq,ordinal});
    });this.fault('after-release');
   }}});
   if(gateError(result.error)){await drainRecovered();control.pause=true;this.store.transaction(()=>this.store.event(id,'RoadmapProgressionBlocked',{message:result.error}));}
  }catch(error){if(gateError(error)){await drainRecovered();control.pause=true;this.store.transaction(()=>this.store.event(id,'RoadmapProgressionBlocked',{message:String(error)}));result={state:'failed',error:String(error),owned:[],trace:[],logs:[],phases:[],identity:{},peakRss:0,stderr:''};}else{if(!abort.signal.aborted||this.suspended.has(id))throw error;result={state:'failed',error:String(error),owned:[],trace:[],logs:[],phases:[],identity:{},peakRss:0,stderr:''};}}finally{this.workflowAdmissions.delete(id);if(!this.suspended.has(id))await recoveryLedger.cleanup();this.controls.delete(id);activeRuns.get(this.store)?.delete(id);}
  this.assertAwake(id);
  const unreconciled=this.store.calls(id).some(r=>!r.blob&&!['cancelled',...(control.pause?['prepared']:[])].includes(r.state)&&!(control.pause&&pendingLimitWaits(this.store,id).some(w=>w.attemptId===r.attempt_id)));
  if(result.state==='succeeded'&&(this.store.calls(id).length!==result.trace.filter(e=>e.type==='call').length||activityCursor<historicalActivity.length||releaseCursor<releaseOrder.length)){result.state='failed';result.error='REPLAY_DIVERGED: ordinal '+(releaseOrder[releaseCursor]??result.trace.filter(e=>e.type==='call').length+1)+' recorded prefix was not consumed';}
  if(control.interruptionFailure){result.state='failed';result.error=control.interruptionFailure;}
  const state=control.interruptionFailure||result.error?.includes('REPLAY_DIVERGED')?'failed':control.stop&&!unreconciled?'stopped':control.pause&&!unreconciled?'paused':result.state==='succeeded'?'succeeded':'failed';
  // Success freezes delivery before settlement; use result finalization as its report endpoint.
  if(state==='succeeded')await this.prepareDelivery(id,result.value??null,'succeeded',this.store.retentionClock());
  if(!control.interruptionFailure)this.store.transaction(()=>{this.store.db.query('UPDATE runs SET state=? WHERE id=?').run(state,id);this.store.event(id,'RunSettled',{state,error:result.error??null});});
  scheduleRunDigest(this.store,id);
  return {...result,state:state==='paused'||state==='stopped'?'failed':state as RunResult['state']};
 }
 async restart(id:string,ordinal:number,confirmation:string):Promise<void>{
  const row=this.store.call(id,ordinal),owned=this.restartables.get(id+':'+ordinal);if(!row||!owned||!this.controls.has(id))throw Error('ATTEMPT_NOT_ACTIVE');if(row.release_seq!==null)throw Error('RESULT_ALREADY_RELEASED');if(row.blob)throw Error('RESULT_ALREADY_SETTLED');const prepared=this.prepared(row),snapshot=parseJSON(this.store.get(id).snapshot) as unknown as Snapshot;if(writerRole(snapshot,prepared.spec.role)&&confirmation!==hash({runId:id,ordinal,attemptId:row.attempt_id,warning:'effects-may-repeat'}))throw Error('MUTATING_RESTART_CONFIRMATION_REQUIRED');
  this.assertProgress(id);
  this.store.transaction(()=>this.store.event(id,'ControlRequested',{action:'restart',ordinal,attemptId:row.attempt_id}));
  await owned.attempt.replace(async()=>{
   const reconciliation=await this.adapter.reconcile(prepared);if(reconciliation.status==='unknown'||reconciliation.status==='running'||reconciliation.status==='rerun-read-only')throw Error('RESTART_OUTCOME_UNKNOWN');const terminal=outcome(reconciliation.value);if(!terminal.ok&&terminal.error.outcomeCertainty==='unknown')throw Error('RESTART_OUTCOME_UNKNOWN');
   if(owned.signal.aborted||this.controls.get(id)?.stop)throw Error('RESTART_CANCELLED');this.store.assertOwner();
   this.assertProgress(id);
   this.store.transaction(()=>{const current=this.current(id,ordinal,row.attempt_id,row.owner_epoch);if(current.release_seq!==null||current.blob)throw Error('RESULT_ALREADY_RELEASED');const run=this.store.get(id);if(run.attempts>=1000)throw Error('ATTEMPT_BUDGET');const attemptId=randomUUID(),sessionId='ses_'+randomUUID(),inputId='msg_'+randomUUID();this.store.db.query('UPDATE attempts SET state=? WHERE id=?').run('superseded',row.attempt_id);this.store.db.query('UPDATE host_calls SET attempt_id=?,session_id=?,input_id=?,state=? WHERE run_id=? AND ordinal=?').run(attemptId,sessionId,inputId,'dispatching',id,ordinal);this.store.db.query('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(attemptId,id,ordinal,sessionId,inputId,'dispatching',row.owner_epoch,run.attempts+1);this.store.db.query('UPDATE runs SET attempts=attempts+1 WHERE id=?').run(id);this.store.event(id,'AttemptPrepared',{ordinal,attemptId,sessionId,inputId,restart:true});});
   this.adapter.releaseTranscript?.(row.session_id);const replacement=this.store.call(id,ordinal)!;owned.row=replacement;this.fault('restart-before-create');if(owned.signal.aborted||this.controls.get(id)?.stop)throw Error('RESTART_CANCELLED');this.assertProgress(id);const attempt=await this.adapter.create(this.prepared(replacement),owned.signal);this.fault('restart-after-create');return {attempt,commit:async(raw:Outcome)=>{const value=await this.persistResult(replacement,raw);owned.release?.();return value;}};
  });
 }
 restartConfirmation(id:string,ordinal:number):string{const row=this.store.call(id,ordinal);if(!row)throw Error('CALL_NOT_FOUND');return hash({runId:id,ordinal,attemptId:row.attempt_id,warning:'effects-may-repeat'});}
 pause(id:string):void{const control=this.controls.get(id);if(!control||control.interruptionFailure)throw Error('RUN_NOT_ACTIVE');this.store.transaction(()=>{this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('pausing',id);this.store.event(id,'ControlRequested',{action:'pause'});});control.pause=true;if(this.workflowAdmissions.get(id)==='queued')control.pauseQueued?.();}
 stop(id:string):void{const control=this.controls.get(id);if(!control||control.interruptionFailure)throw Error('RUN_NOT_ACTIVE');this.store.transaction(()=>{this.store.db.query('UPDATE runs SET state=? WHERE id=?').run('stopping',id);this.store.event(id,'ControlRequested',{action:'stop'});});control.stop=true;control.abort.abort();}
 async relaunch(id:string):Promise<string>{const old=this.store.get(id);if(!['stopped','failed'].includes(old.state))throw Error('RELAUNCH_REQUIRES_CONFIRMED_TERMINAL');const snapshot=parseJSON(old.snapshot) as unknown as Snapshot;const {project:_p,apiVersion:_a,...input}=snapshot;return this.propose(input,id);}
 /** Leads must not read a tolerated agent failure as a finished job, so failures head the completion. */
 private async agentFailureNotice(id:string){
  const calls=this.store.calls(id);const uncertain=new Set((this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='AttemptUncertain'").all(id) as {payload:string}[]).map(e=>String(JSON.parse(e.payload).attemptId)));const failed:string[]=[];let lost=0;
  for(const call of calls){if(!call.blob)continue;try{const value=outcome(await this.store.readArtifact({hash:call.blob,bytes:call.bytes!}));if(value.ok)continue;const isLost=uncertain.has(call.attempt_id);if(isLost)lost++;failed.push(String(object(parseJSON(call.spec)).label??'agent-'+call.ordinal)+' ('+value.error.code+(isLost?', outcome lost':'')+')');}catch{}}
  if(!failed.length)return '';
  const revisions=this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_revisions'").get();const stable=(revisions?(this.store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string}|null)?.run_id:undefined)??id;
  return 'WARNING: '+failed.length+' of '+calls.length+' agents did not succeed: '+failed.slice(0,20).join(', ')+'. '+(lost?'Ultracode could not determine what '+(lost===1?'that agent':'those agents')+' did, so changes may be partly applied: inspect the workspace before continuing. ':'')+'Do not treat this run as done. Retry it in place with ultracode_run({resumeFromRunId:"'+stable+'"}) once the cause is addressed.\n\n';
 }
 private stableRun(id:string){const revisions=this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_revisions'").get();return (revisions?(this.store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(id) as {run_id:string}|null)?.run_id:undefined)??id;}
 /** Prompt length of every agent that actually ran in this attempt; replayed calls are not counted. */
 private promptSizes(id:string){const out:{label:string;chars:number}[]=[];for(const call of this.store.calls(id)){if(!(this.store.db.query('SELECT 1 FROM attempts WHERE run_id=? AND ordinal=? LIMIT 1').get(id,call.ordinal)))continue;try{const spec=object(parseJSON(call.spec));if(typeof spec.prompt==='string')out.push({label:String(spec.label??'agent-'+call.ordinal),chars:spec.prompt.length});}catch{}}return out;}
 async prepareDelivery(id:string,value:unknown,state?:string,finalizedAt?:number):Promise<string>{
  const existing=this.store.db.query('SELECT id FROM completion_deliveries WHERE run_id=?').get(id) as {id:string}|null;if(existing)return existing.id;
  this.store.transaction(()=>recordVerification(this.store,id,value,'workflow'));
  // Any explicit envelope (passing or failing) settles its milestone; only a plain success awaits verification.
  const envelope=completionVerification(value)!==undefined;
  const returned=value,failures=storedVerification(this.store,id);if(failures.length)value={result:value,verificationFailures:failures};
  const ref=await this.store.artifact(id,value),deliveryId='delivery_'+randomUUID();this.fault('before-outbox');
  const digest=await runDigest(this.store,id,state,finalizedAt);const origin=String(this.store.head(id).origin??'');
  // The lead re-reads this text every later turn: failing checks and the result are summarized; inspect keeps them in full.
  const preview=resultPreview(returned,this.store.completionResultChars),run=this.stableRun(id);
  const note=preview.truncated?'Result shortened from '+preview.total+' characters. Read the full result with ultracode_control({action:"inspect",id:"'+run+'"}) (result; add input.resultOffset for later pages).':'';
  // A bound run's rejected roadmapVerification leads the text, ahead of every other notice.
  // Failed checks still settle the milestone (unstable); only an unrecordable envelope leaves it awaiting verification.
  const rejection=envelope?roadmapRejection(this.store,run,completionVerification(returned)):'';
  const agentFailure=await this.agentFailureNotice(id);
  const checkpoint=origin?roadmapCheckpoint(this.store,origin,{runId:run,succeeded:state==='succeeded',verified:envelope&&!unrecordable(rejection)}):'';
  const text=rejection+agentFailure+failingChecks(failures)+problemNotice(storedProblems(this.store,id))+checkpoint+(digest.summary??digest.body)+promptNotice(this.promptSizes(id),this.store.promptWarningChars)+completionText(preview.text,note,digest.state!=='succeeded'||!!agentFailure);
  this.store.transaction(()=>{this.store.reference(id,ref);this.store.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run(deliveryId,id,'prepared',ref.hash,ref.bytes);rememberDelivery(this.store,deliveryId,text);this.store.event(id,'NotificationPrepared',{deliveryId,...ref});});this.fault('after-outbox');return deliveryId;
 }
 async deliver(id:string,sink:Delivery):Promise<void>{
  return withDeliveryLock(this.store,id,async()=>{
  this.store.assertOwner();
  const row=this.store.db.query('SELECT * FROM completion_deliveries WHERE run_id=?').get(id) as {id:string;state:string;blob:string;bytes:number}|null;if(!row||row.state==='accepted')return;
  if(row.state==='sending'){
   const found=await sink.inspect(row.id);if(found==='unknown')throw Error('DELIVERY_UNKNOWN');if(found==='accepted'){this.ack(id,row.id);return;}
   // A definitive absence is required before retrying the same stable delivery ID.
  }
  const value=await this.store.readArtifact({hash:row.blob,bytes:row.bytes});
  this.store.transaction(()=>{this.store.db.query('UPDATE completion_deliveries SET state=? WHERE id=?').run('sending',row.id);});this.fault('before-notify');
  await sink.send(row.id,value);this.fault('after-notify');this.ack(id,row.id);
  });
 }
 private ack(id:string,deliveryId:string):void{this.store.transaction(()=>{this.store.db.query('UPDATE completion_deliveries SET state=? WHERE id=?').run('accepted',deliveryId);this.store.event(id,'NotificationAccepted',{deliveryId});});}
}
