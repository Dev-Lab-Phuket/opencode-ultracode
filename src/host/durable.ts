import type {Context} from '@opencode/plugin/promise/plugin';
import {Store,hash} from '../storage/store';
import type {Snapshot,Prepared} from '../supervisor/controller';
import {parseJSON,canonical,object} from '../contracts/json';
import type {Rule} from './policy';
import {OpenCodeAdapter} from './adapter';
import {installOwnershipBoundary} from './ownership';
import {invokingWorkspace} from '../workspaces/invoking';
import type {Controller} from '../supervisor/controller';
import type {JSONValue} from '../contracts/json';
import {AgentIsolation} from '../workspaces/agent-isolation';
import {runIdentity} from '../storage/workflow-sources';
import {resolveOriginAgent,originDirectory} from './origin';
import {validateLimitOptions} from './limits';
import {validateMaxToolCalls} from '../contracts/v1';
import {resourceSignalsOption} from './resources';
import {problemReportsOption} from '../storage/problems';
import {limitWaits} from '../supervisor/limit-waits';
import {RoadmapStore} from '../roadmap/store';
import {assertProgression} from '../roadmap/progression';
/** Only new native work is gated; inspection and settlement retain their existing authority. */
export function assertRunDispatch(store:Store,runId:string){const roadmaps=new RoadmapStore(store,true),binding=roadmaps.binding(runId);if(binding)assertProgression(roadmaps.get(binding.roadmapId),binding);}
/** Stable per interrupted turn, not per process restart; journal before native delivery. */
export function restartContinuations(store:Store,runId:string,p:Prepared,create=false,interruptedTurn?:string){
 store.assertOwner();const rows=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RestartContinuation' ORDER BY seq").all(runId) as {payload:string}[];
 const entries=rows.map(r=>JSON.parse(r.payload)).filter(r=>r.attemptId===p.attemptId) as {id:string;text:string;interruptedTurn?:string}[];
 if(!create)return entries.map(({id,text})=>({id,text}));
 const existing=interruptedTurn?entries.find(e=>e.interruptedTurn===interruptedTurn):undefined;if(existing)return [{id:existing.id,text:existing.text}];
 const count=(store.db.query("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'").get(runId) as {n:number}).n;
 if(count===0)return [];
 // Reuse the existing bounded restart allowance, including across repeated adapters.
 if(interruptedTurn&&entries.filter(e=>e.interruptedTurn!==undefined).length>=Math.min(count,32))return [];
 const id='msg_'+hash(interruptedTurn?{attempt:p.attemptId,interruptedTurn}:{attempt:p.attemptId,restart:count}).slice(0,32);
 const prior=entries.find(e=>e.id===id);if(prior)return [{id:prior.id,text:prior.text}];
 const text='This session was interrupted by an OpenCode restart. Some tool calls may or may not have taken effect. Do not replay the interrupted invocation or assume it failed. Inspect the current state of files and any external state or durable receipts before deciding what remains; do not repeat effects already applied. If an effect cannot be established, report the uncertainty instead of blindly repeating it. Continue the original task in this session and return the required output. Request required native permissions again; never assume approval.';
 store.transaction(()=>store.event(runId,'RestartContinuation',{attemptId:p.attemptId,id,text,...(interruptedTurn?{interruptedTurn}:{})}));
 return [{id,text}];
}
/** Preserve unchanged recovery deadlines across adapter/process recreation. */
export function recoveryObservation(store:Store,runId:string,p:Prepared,signature:string,since:number){
 store.assertOwner();const row=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RestartObservation' AND json_extract(payload,'$.attemptId')=? ORDER BY seq DESC LIMIT 1").get(runId,p.attemptId) as {payload:string}|null;
 const previous=row?JSON.parse(row.payload) as {signature?:unknown;since?:unknown}:undefined;
 if(previous?.signature===signature&&typeof previous.since==='number'&&Number.isFinite(previous.since))return Math.min(previous.since,since);
 store.transaction(()=>store.event(runId,'RestartObservation',{attemptId:p.attemptId,signature,since}));return since;
}
/** Install from an approved immutable controller snapshot, never guest metadata. */
export async function installDurableAdapter(ctx:Context,store:Store,runId:string,autoResume=false,parent?:string,parentDirectory?:string){
 const resumeInterruptedTools=ctx.options.resumeInterruptedTools;if(resumeInterruptedTools!==undefined&&typeof resumeInterruptedTools!=='boolean')throw Error('RESUME_INTERRUPTED_TOOLS_BOOLEAN');
 const failOnRefusedTools=ctx.options.failOnRefusedTools;if(failOnRefusedTools!==undefined&&typeof failOnRefusedTools!=='boolean')throw Error('FAIL_ON_REFUSED_TOOLS_BOOLEAN');
 const stopLeftoverCommands=ctx.options.stopLeftoverCommands;if(stopLeftoverCommands!==undefined&&typeof stopLeftoverCommands!=='boolean')throw Error('STOP_LEFTOVER_COMMANDS_BOOLEAN');
 const boundary=await installOwnershipBoundary(ctx,store);
 const row=store.get(runId),snapshot=parseJSON(row.snapshot) as unknown as Snapshot;
 if(runIdentity(store,snapshot)!==row.identity)throw Error('SNAPSHOT_CORRUPT');
 const approval=store.db.query('SELECT identity FROM workflow_approvals WHERE run_id=?').get(runId) as {identity:string}|null;
 if(approval?.identity!==row.identity)throw Error('APPROVAL_REQUIRED');
 const policy=object(snapshot.policy);const rules=policy.rules;
 if(!Array.isArray(rules)||!rules.every(r=>r&&typeof r==='object'&&typeof r.action==='string'&&typeof r.resource==='string'&&['allow','ask','deny'].includes(r.effect)))throw Error('NATIVE_POLICY_REQUIRED');
 if(typeof policy.originPolicyHash!=='string')throw Error('ORIGIN_POLICY_SNAPSHOT_REQUIRED');
 const models=object(snapshot.models);if(!Object.values(models).every(v=>typeof v==='string'))throw Error('MODEL_MAPPING_REQUIRED');
 return OpenCodeAdapter.install(ctx,{prepareIsolation:p=>new AgentIsolation(store,snapshot.workspace).prepare(p),originAgentSnapshot:policy.originAgentSnapshot as never,agentSnapshots:policy.agentSnapshots as never,origin:snapshot.origin,...(parent?{parent}:{}),...(parent&&parentDirectory?{parentDirectory}:{}),workspace:snapshot.workspace,originPolicyHash:policy.originPolicyHash as string,runPolicy:rules as Rule[],models:models as Record<string,string>,agents:policy.agents as Record<string,string>|undefined,roles:policy.roles as Record<string,{base:"reader"|"writer"}>|undefined,prompts:policy.prompts as Record<string,string[]>|undefined,
  inheritOriginPermissions:policy.inheritOriginPermissions===true,
  stallMs:policy.stallMs as number|undefined,
  // Read live, not from the run snapshot: the bound also protects runs proposed before it existed.
  maxToolCalls:validateMaxToolCalls(ctx.options.maxToolCalls),
   resourceSignals:resourceSignalsOption(ctx.options.resourceSignals),
   problemReports:problemReportsOption(ctx.options.problemReports),
  hostAgentNames:policy.hostAgentNames as string[]|undefined,configuredRoles:policy.configuredRoles as string[]|undefined,
  autoResume,
  resumeInterruptedTools:resumeInterruptedTools!==false,
  failOnRefusedTools:failOnRefusedTools!==false,
  stopLeftoverCommands:stopLeftoverCommands!==false,
  limitWaitCount:()=>limitWaits(store,runId).length,
  recoveryObservation:(p,signature,since)=>recoveryObservation(store,runId,p,signature,since),
  continuations:p=>(store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type IN ('RestartContinuation','OutputRepairRequested','LimitContinuation') ORDER BY seq").all(runId) as {payload:string}[]).map(r=>JSON.parse(r.payload)).filter(r=>r.attemptId===p.attemptId).map(r=>({id:String(r.id),text:String(r.text)})),
  restartContinuation:(p,create,interruptedTurn)=>restartContinuations(store,runId,p,create,interruptedTurn),
  outputRepairs:(p,error)=>{
   store.assertOwner();const call=store.call(runId,p.ordinal);if(call?.attempt_id!==p.attemptId)throw Error('STALE_ATTEMPT');
   const rows=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='OutputRepairRequested' ORDER BY seq").all(runId) as {payload:string}[];
   const entries=rows.map(r=>JSON.parse(r.payload)).filter(r=>r.attemptId===p.attemptId).map(r=>({id:String(r.id),text:String(r.text)}));
   if(error!==undefined&&entries.length<2){const id='msg_'+hash({attempt:p.attemptId,repair:entries.length+1}).slice(0,32),text='Return only valid JSON matching the requested schema. No prose or code fences. Validation error: '+error+'\nRequested JSON Schema: '+canonical(p.spec.outputSchema??true);store.transaction(()=>store.event(runId,'OutputRepairRequested',{attemptId:p.attemptId,round:entries.length+1,id,text}));entries.push({id,text});}
   return entries;
  },
  authorizeSession:(id,guard)=>boundary.authorize(id,guard),
  ownsSession:sessionID=>!!store.db.query('SELECT session_id FROM owned_sessions WHERE run_id=? AND session_id=?').get(runId,sessionID),
  assertCurrent:(p:Prepared)=>{const owner=store.assertOwner(),call=store.call(runId,p.ordinal);if(p.runId!==runId||!call||call.attempt_id!==p.attemptId||call.session_id!==p.sessionId||call.input_id!==p.inputId||(call.owner_epoch!==owner.epoch||p.epoch!==owner.epoch)||p.epoch!==call.owner_epoch||call.spec!==canonical(p.spec)||store.get(runId).identity!==row.identity)throw Error('STALE_ATTEMPT');},
  assertExecutable:(p:Prepared)=>{const run=store.head(runId),call=store.call(runId,p.ordinal);if(!['running','recovering','pausing'].includes(run.state)||!call||!['dispatching'].includes(call.state)||call.blob)throw Error('ATTEMPT_NOT_EXECUTABLE');},
  assertDispatch:()=>assertRunDispatch(store,runId),
 });
}

/** Capture native authority and invoking baseline BEFORE immutable proposal/approval. */
export async function proposeNativeRun(ctx:Context,controller:Controller,input:{limitWaits?:number;limitHorizonMs?:number;stallMs?:number;budget?:number;workflows?:{name:string;source:string}[];argsPresent?:boolean;source:string;resumeFromRunId?:string;title?:string;workspace?:string;args:JSONValue;origin:string;rules:Rule[];models:Record<string,string>;inheritOriginPermissions?:boolean;roles?:Record<string,{base:"reader"|"writer"}>;prompts?:Record<string,string[]>;agents?:Record<string,string>}){
 const origin=await ctx.session.get({sessionID:input.origin});
 const agent=input.inheritOriginPermissions?await resolveOriginAgent(ctx,origin,true):undefined;
 const directory=originDirectory(ctx,origin),workspace=await invokingWorkspace(input.workspace??directory,directory);
 const agents=input.agents??Object.fromEntries(Object.keys(input.roles??{reader:0,writer:0,reviewer:0,verifier:0}).map(role=>[role,'ultracode']));const agentSnapshots:Record<string,unknown>={};for(const name of new Set(Object.values(agents)))agentSnapshots[name]=(await ctx.agent.get({agentID:name})).data;
 const {runScriptsDirectory}=await import('../library/run-scripts');// Only the conductor validates disjoint ownership before requesting shared writers.
 const policy={title:input.title??'workflow',runScriptsDirectory:runScriptsDirectory(controller.store.root,controller.store.project,undefined),inheritOriginPermissions:input.inheritOriginPermissions===true,...(agent?{originAgentSnapshot:agent}:{}),agentSnapshots,agents,rules:input.rules,...(input.roles?{roles:input.roles,prompts:input.prompts??{}}:{}),originPolicyHash:hash([agent?.permissions??[],origin.permissions??[]])} as JSONValue;
 const baseline=workspace.baseline as JSONValue;
 object(policy).argsPresent=input.argsPresent!==false;
 object(policy).stallMs=(await import('../contracts/v1')).validateStallMs(input.stallMs??600000);
 Object.assign(object(policy),validateLimitOptions(input.limitWaits,input.limitHorizonMs));
 const {sessionDirectories}=await import('../library/workflows');object(policy).scriptDirectories=[object(policy).runScriptsDirectory,...await sessionDirectories(ctx,input.origin)] as JSONValue;
 const available:string[]=[];const probe=await ctx.agent.transform(editor=>{for(const a of editor.list())available.push(String(a.id));});await probe.dispose();object(policy).hostAgentNames=available;object(policy).configuredRoles=Object.keys((await (await import('./configuration')).agentConfiguration(ctx)).roles);
 if(input.budget!==undefined){if(!Number.isSafeInteger(input.budget)||input.budget<1)throw Error('BUDGET_OPTION');object(policy).budget=input.budget;}if(input.workflows)object(policy).workflows=input.workflows;
 const id=await controller.propose({source:input.source,...(input.resumeFromRunId?{resumeFromRunId:input.resumeFromRunId}:{}),args:input.args,origin:origin.id,workspace:workspace.directory,policy,models:input.models,baseline});
 return {id,identity:controller.store.head(id).identity,baseline,workspace};
}
