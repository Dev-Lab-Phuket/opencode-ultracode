import type {Context} from '@opencode/plugin/promise/plugin';
import * as Tool from '@opencode/plugin/promise/tool';
import type {DurableAdapter,Prepared,Reconciliation} from '../supervisor/controller';
import type {Attempt} from '../runtime/runner';
import {canonical,parseJSON,type JSONValue} from '../contracts/json';
import {spec as validateSpec,DEFAULT_MAX_TOOL_CALLS,DEFAULT_STALL_MS,type Outcome,type Usage} from '../contracts/v1';
import {resourceSignalText} from './resources';
import {PROBLEM_TOOL,PROBLEM_INSTRUCTION} from '../storage/problems';
import {createHash,randomUUID} from 'node:crypto';
import {DEFAULT_ACTION,intersect,match,runPolicyLayer,type Rule} from './policy';
import {profile} from '../agents/profiles';
import {listed,roleDenied,compiledRoleRules,mutationActions} from '../agents/role-policy';
import {resolveEffort} from './effort';
import {validateWorkspacePlacement} from '../workspaces/invoking';
import {nativeUsage,terminalConsistent} from '../agents/usage';
import {parseAgentOutput,JSON_INSTRUCTION} from './output';
import {nativeFailureReason} from './native-failure';
import {OWNED_CHILD_RECONNECT_BLOCKED} from './ownership';
import {classifyLimit,settledProviderError} from './limits';
import {isolationPushDenied} from '../workspaces/git';
import type {Isolation} from '../workspaces/agent-isolation';
import {resolve} from 'node:path';
import {CreationNotStarted,modelAvailabilityTimeout} from '../runtime/creation';
import {adapterTiming} from './test-timing';
import {modelLookup} from './models';
import {resolveOriginAgent,originDirectory} from './origin';
import {progressionError} from '../roadmap/progression';
import {Transcripts,nativeHistoryFailure} from './transcript';
type Session=Awaited<ReturnType<Context['session']['get']>>;
type ToolCall={sessionID:string;messageID:string;id:string};
/** The host's own tool that interrupts a session and stops its background commands; its permission has the same name. */
const INTERRUPT_TOOL='opencode_session_interrupt';
const toolCallKey=(messageID:string,id:string,name:string)=>JSON.stringify([messageID,id,name]);
class ToolRefusal extends Tool.Error {constructor(readonly code:string,message=code){super({message});}}
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
// Host transcripts grow without bound; compare them by fingerprint, never through the bounded journal encoder.
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)??'null').digest('hex');
const reconnectRefusal=(error:{type:string;message:string}|undefined)=>error?.message===OWNED_CHILD_RECONNECT_BLOCKED&&(error.type==='tool.execution'||error.type==='session.context');
const agentPrompt=(p:Prepared,prompts:string[]=[])=>[p.spec.prompt,...prompts,...(p.spec.outputSchema===undefined?[]:['Return only the JSON object, no prose before or after.'])].join('\n\n');
type SessionAgent=Awaited<ReturnType<Context["agent"]["get"]>>["data"];
export interface NativeRun {
 origin:string;workspace:string;runPolicy:Rule[];models:Record<string,string>;agents?:Record<string,string>;
 /** Workflow run session that parents units; the origin lead when absent. Policy and permissions still come from the origin. */
 parent?:string;
 /** Location of a run session placed in the run workspace; its non-isolated units are attached children there. */
 parentDirectory?:string;
 hostAgentNames?:string[];configuredRoles?:string[];
 roles?:Record<string,import("./configuration").RoleDefinition>;prompts?:Record<string,string[]>;agentSnapshots?:Record<string,SessionAgent>;
 assertWorkspace?():Promise<void>;
 prepareIsolation?(p:Prepared):Promise<Isolation>;
 outputRepairs?(p:Prepared,error?:string):{id:string;text:string}[];
 restartContinuation?(p:Prepared,create?:boolean,interruptedTurn?:string):{id:string;text:string}[];
 continuations?(p:Prepared):{id:string;text:string}[];
 limitWaitCount?():number;
 recoveryObservation?(p:Prepared,signature:string,since:number):number;
 autoResume?:boolean;
 resumeInterruptedTools?:boolean;
 failOnRefusedTools?:boolean;
 /** Stop background commands agents left running when the workflow finishes; default true. */
 stopLeftoverCommands?:boolean;
 modelAvailabilityTimeoutMs?:number;
 stallMs?:number;
 /** Tool calls (nested Code Mode calls included) one owned session may start before it is interrupted; 0 disables. */
 maxToolCalls?:number;
 /** Show agents elapsed time, the stall window and tool-call use in their system context; default true. */
 resourceSignals?:boolean;
 /** Tell agents about the problem-report tool when it is available; default true. */
 problemReports?:boolean;
 inheritOriginPermissions?:boolean;
 originPolicyHash?:string;
 originAgentSnapshot?:SessionAgent;
 /** Must reject stale owner/attempt and bind this run to the approved immutable snapshot. */
 assertCurrent(prepared:Prepared):void;
 assertExecutable?(prepared:Prepared):void;
 /** Rechecked immediately before every new native prompt, never during observation/drain. */
 assertDispatch?(prepared:Prepared):void;
 /** Durable ownership lookup must remain true even if all child metadata is removed. */
 ownsSession(sessionID:string):boolean;
 authorizeSession?(sessionID:string,guard:()=>Promise<void>):()=>void;
}
interface Binding {prepared:Prepared;origin:Session;agentID:string;agentHash:string;agentRules:Rule[];sessionRules:Rule[];observedRules?:Rule[];permissionPending?:boolean;transcriptReleased?:boolean;ranTools?:boolean;mentionsPersistent?:boolean;admission?:Promise<boolean>;refusals?:Map<string,string>;layers:Rule[][];model:{providerID:string;id:string;variant?:string};identity:JSONValue}
export class OpenCodeAdapter implements DurableAdapter {
 private transcripts?:Transcripts;
 private bindings=new Map<string,Binding>();
 private registrations:{dispose():Promise<void>}[]=[];
 private authorizations=new Map<string,()=>void>();
 private admitted=new Set<string>();
 private interruptionReasons=new Map<string,string>();
 private revoked=new Set<string>();
 private observations=new Map<string,{signature:string;since:number;polls:number}>();
 private idleWaits=new Map<string,{key:string;abort:AbortController;result:Promise<boolean|undefined>;status:'pending'|'idle'|'error'}>();
 private recoveringTools=new Map<string,Promise<boolean>>();
 private continuationProgress=new Map<string,{input:string;progress:string}>();
 private toolCalls=new Map<string,number>();
 private stopping=new Set<string>();
 /** Sessions this adapter created, so every tool call passed its hook, and those that started a persistent command. */
 private created=new Set<string>();
 private persistent=new Set<string>();
 /** Record only failures before the tool body starts, not errors returned by the body. */
 private refuseTool(call:ToolCall,name:string,error:unknown):never{
  const binding=this.bindings?.get(call.sessionID);
  if(binding&&call.id&&this.config.failOnRefusedTools!==false){
   binding.refusals??=new Map();
   binding.refusals.set(toolCallKey(call.messageID,call.id,name),error instanceof ToolRefusal?error.code:'TOOL_GUARD_REFUSED');
  }
  throw error;
 }
 /** A running tool suspends the stall window, so a tool loop (for example a Code Mode script polling forever) needs its own bound. */
 private countToolCall(sessionID:string){
  const limit=this.config.maxToolCalls??DEFAULT_MAX_TOOL_CALLS;if(limit<=0)return;
  this.toolCalls??=new Map();const count=(this.toolCalls.get(sessionID)??0)+1;this.toolCalls.set(sessionID,count);if(count<=limit)return;
  const reason='TOOL_CALL_LIMIT: the agent started more than '+limit+' tool calls (maxToolCalls) and was interrupted';
  if(!this.interruptionReasons.has(sessionID)){this.interruptionReasons.set(sessionID,reason);void this.ctx.session.interrupt({sessionID}).catch(()=>{});}
  throw new ToolRefusal('TOOL_CALL_LIMIT',reason);
 }
 private suspended=false;
 private closed=false;
 suspend(){this.suspended=true;for(const wait of this.idleWaits?.values()??[])wait.abort.abort();this.idleWaits?.clear();}
 private constructor(readonly ctx:Context,readonly config:NativeRun){}
 private definition(role:string){const configured=this.config.roles?.[role];if(configured)return configured;if(['reader','writer','reviewer','verifier'].includes(role))return {base:profile(role)};if(this.config.hostAgentNames?.includes(role)&&this.config.agents?.[role]===role)return {...this.config.roles?.writer,base:'writer' as const,agent:role};return this.config.roles?.writer??{base:'writer' as const};}
 private denied(role:string,name:string,action?:string){return roleDenied(this.definition(role),name,action);}
 private rules(role:string){return compiledRoleRules(this.definition(role));}
 static async install(ctx:Context,config:NativeRun){
  const adapter=new OpenCodeAdapter(ctx,config);await adapter.hooks();return adapter;
 }
 private async bind(p:Prepared):Promise<Binding>{
  this.config.assertCurrent(p);validateSpec(p.spec);profile(this.definition(p.spec.role).base);
  if(!p.sessionId||!p.inputId||!p.attemptId||!Number.isSafeInteger(p.epoch)||p.epoch<1)throw Error('ATTEMPT_IDENTITY_INVALID');
  const origin=await this.ctx.session.get({sessionID:this.config.origin});
  const directory=originDirectory(this.ctx,origin);
  const persisted=this.bindings.get(p.sessionId);if(persisted){if(digest(persisted.prepared)!==digest(p))throw Error('ATTEMPT_IDENTITY_CONFLICT');return persisted;}
  const agent=this.config.inheritOriginPermissions?(this.config.originAgentSnapshot??await resolveOriginAgent(this.ctx,origin,true)):undefined;const originRules=agent?.permissions??[];
  const agentID=this.config.agents?.[p.spec.role]??'ultracode';const selectedAgent=this.config.agentSnapshots?.[agentID]??(await this.ctx.agent.get({agentID})).data;if(!selectedAgent)throw Error('AGENT_UNAVAILABLE:'+agentID);const effective=selectedAgent;const agentHash=digest(selectedAgent);
  if(this.config.inheritOriginPermissions&&this.config.originPolicyHash&&this.config.originPolicyHash!==digest([originRules,origin.permissions??[]]))throw Error('ORIGIN_POLICY_DRIFT');
  await this.config.assertWorkspace?.();const isolation=p.spec.isolation?await this.config.prepareIsolation?.(p):undefined;if(p.spec.isolation&&!isolation)throw Error('ISOLATION_UNAVAILABLE');const workspace=isolation?{directory:isolation.workspace}:await validateWorkspacePlacement(p.spec.workspace??this.config.workspace,this.config.assertWorkspace?this.config.workspace:directory);
  if(!isolation&&workspace.directory!==(await validateWorkspacePlacement(this.config.workspace,this.config.assertWorkspace?this.config.workspace:directory)).directory)throw Error('WORKSPACE_UNAPPROVED');
  const selected=this.config.models[p.spec.role]??this.config.models[profile(this.definition(p.spec.role).base)];
  if(!selected)throw Error('MODEL_MAPPING_REQUIRED:'+p.spec.role+': configure roles.'+p.spec.role+'.model (provider/model), the originating session or agent model, or the host default model');const definition=this.definition(p.spec.role);let variants:string[]=[];const baseSlash=selected.indexOf('/');if(baseSlash<1||baseSlash===selected.length-1)throw Error('MODEL_UNAVAILABLE');let found=false;const deadline=Date.now()+(this.config.autoResume?modelAvailabilityTimeout(this.config.modelAvailabilityTimeoutMs):0);
  // Read-only lookup: a catalog transform probe makes the host rebuild its catalog and every tab refetch models.
  const lookup=modelLookup(this.ctx,selected.slice(0,baseSlash),selected.slice(baseSlash+1));
  do{if(this.suspended)throw Error('SERVICE_SUSPENDED');const candidate=await lookup(Date.now()>=deadline);found=!!candidate;variants=candidate?.variants??[];if(found||Date.now()>=deadline)break;await Bun.sleep(Math.max(0,Math.min(adapterTiming().pollMs,deadline-Date.now())));}while(!found);if(!found)throw Error('MODEL_UNAVAILABLE');
  const resolution=resolveEffort(selected,definition,p.spec.effort,variants);const warnings:string[]=[];if(p.spec.model!==undefined&&p.spec.model!==resolution.model)warnings.push('model '+p.spec.model+' ignored; role resolves to '+resolution.model);
  const slash=resolution.model.indexOf('/');if(slash<1||slash===resolution.model.length-1)throw Error('MODEL_UNAVAILABLE');const model={providerID:resolution.model.slice(0,slash),id:resolution.model.slice(slash+1),...(resolution.variant?{variant:resolution.variant}:{})};
  const resolved=resolution.model===selected?{variants}:await modelLookup(this.ctx,model.providerID,model.id)(true);if(!resolved)throw Error('MODEL_UNAVAILABLE');if(resolution.variant&&!resolved.variants.includes(resolution.variant))throw Error('MODEL_VARIANT_UNAVAILABLE');
  const sameOrigin=(await validateWorkspacePlacement(directory,directory)).directory===workspace.directory;
  // A run session moved into this run's other worktree parents its units there; children take their parent's location.
  const placed=!sameOrigin&&!isolation&&!this.config.assertWorkspace&&!!this.config.parent&&!!this.config.parentDirectory&&(await validateWorkspacePlacement(this.config.parentDirectory,this.config.parentDirectory).then(v=>v.directory,()=>undefined))===workspace.directory;
  const identity={...(isolation?{isolation}:{}),runId:p.runId,ordinal:p.ordinal,attemptId:p.attemptId,sessionId:p.sessionId,inputId:p.inputId,origin:origin.id,...(this.config.parent?{parent:this.config.parent}:{}),workspace:sameOrigin&&!isolation?directory:placed?this.config.parentDirectory!:workspace.directory,detached:!!this.config.assertWorkspace||!!isolation||(!sameOrigin&&!placed),...(placed?{placed:true}:{}),roleBase:this.definition(p.spec.role).base,prompts:this.config.prompts?.[p.spec.role]??[],specHash:digest(p.spec),policyHash:digest([...(this.config.inheritOriginPermissions?[originRules,origin.permissions??[]]:[]),effective.permissions,this.config.runPolicy,this.rules(p.spec.role)]),model,effort:resolution.effort??null,effortNote:[resolution.note,...warnings].filter(Boolean).join('; ')||null,warnings,agentID,agentHash} as unknown as JSONValue;
  // Nonempty explicit snapshot avoids host configured-agent fallback for empty lists.
  const globals=await (await import('./global-permissions')).globalPermissionRules(this.ctx);const remaining=[...globals];const sessionRules:Rule[]=selectedAgent.permissions.filter(rule=>{const i=remaining.findIndex(r=>digest(r)===digest(rule));if(i<0)return true;remaining.splice(i,1);return false;});if(!sessionRules.length)sessionRules.push({action:'ultracode.snapshot.sentinel',resource:'*',effect:'deny'});
  sessionRules.push(...this.rules(p.spec.role));if(isolation)sessionRules.push({action:'shell',resource:'*git*push*',effect:'deny'});
  const binding={prepared:p,origin,agentID,agentHash,agentRules:[...originRules],sessionRules,layers:[...(this.config.inheritOriginPermissions?[[{action:'*',resource:'*',effect:'ask' as const},...originRules],[...(origin.permissions??[])]]:[]),[...selectedAgent.permissions],globals,runPolicyLayer(this.config.runPolicy),this.rules(p.spec.role)],model,identity};
  const old=this.bindings.get(p.sessionId);if(old&&digest(old.identity)!==digest(identity))throw Error('ATTEMPT_IDENTITY_CONFLICT');
  this.bindings.set(p.sessionId,binding);
  if(!this.authorizations.has(p.sessionId)&&this.config.authorizeSession)this.authorizations.set(p.sessionId,this.config.authorizeSession(p.sessionId,async()=>{await this.guard(p.sessionId);}));
  return binding;
 }
 private async guard(sessionID:string):Promise<Binding|undefined>{
  const session=await this.ctx.session.get({sessionID});const binding=this.bindings.get(sessionID);
  // Owned-child metadata is never authority: known IDs AND persisted identity are mandatory.
  if(!binding){if(this.config.ownsSession(sessionID))throw new Tool.Error({message:'OWNED_CHILD_UNREGISTERED'});return;}
  this.config.assertCurrent(binding.prepared);
  await this.config.assertWorkspace?.();
  if(digest(session.metadata?.ultracode??null)!==digest(binding.identity)||session.parentID!==((binding.identity as {detached:boolean}).detached?undefined:this.config.parent??this.config.origin)||session.agent!==binding.agentID)throw new Tool.Error({message:'OWNED_CHILD_IDENTITY_INVALID'});
  this.verify(session,binding);
  const origin=await this.ctx.session.get({sessionID:this.config.origin});
  const agent=this.config.inheritOriginPermissions?(this.config.originAgentSnapshot??await resolveOriginAgent(this.ctx,origin,true)):undefined;
  if(this.config.inheritOriginPermissions&&origin.agent!==binding.origin.agent)throw new Tool.Error({message:'ORIGIN_POLICY_DRIFT'});
  if(!this.config.agentSnapshots?.[binding.agentID]&&digest((await this.ctx.agent.get({agentID:binding.agentID})).data)!==binding.agentHash)throw new Tool.Error({message:'AGENT_CONFIGURATION_DRIFT'});
  if(this.config.inheritOriginPermissions&&digest([agent?.permissions??[],origin.permissions??[]])!==digest([binding.agentRules,binding.origin.permissions??[]]))throw new Tool.Error({message:'ORIGIN_POLICY_DRIFT'});
  return binding;
 }
 private transcript(sessionID:string){
  this.transcripts??=new Transcripts();
  const binding=this.bindings?.get(sessionID);
  if(!this.closed&&!this.suspended&&binding?.transcriptReleased!==true)this.transcripts.track(sessionID);
  return this.transcripts.read(this.ctx,sessionID);
 }
 releaseTranscript(sessionID:string){
  const binding=this.bindings.get(sessionID);if(binding)binding.transcriptReleased=true;
  this.transcripts?.forget(sessionID);
 }
 private async executableAuthority(sessionID:string,messageID:string):Promise<Binding|undefined>{
  const b=await this.guard(sessionID);if(!b)return;
  const transcript=await this.transcript(sessionID).catch(error=>{const failure=nativeHistoryFailure(error);if(failure)throw new ToolRefusal(failure.error.code,failure.error.code+': '+failure.error.message);throw error;});
  const execution=await this.ctx.session.get({sessionID});this.verify(execution,b);
  const inputs=transcript.filter(m=>m.type==='user'),expected=[b.prepared.inputId,...this.repairs(b.prepared).map(r=>r.id)];
  if(inputs.length!==expected.length||inputs.some((m,i)=>m.id!==expected[i]))throw new Tool.Error({message:'EXCLUSIVE_INPUT_REQUIRED'});
  const types=transcript.map(m=>m.type),inputIndex=types.lastIndexOf('user'),idleIndex=types.lastIndexOf('idle'),assistantIndex=types.lastIndexOf('assistant');
  if(idleIndex>=inputIndex)throw new ToolRefusal(execution.outcome?'ATTEMPT_TERMINAL':'EXECUTION_CORRELATION_REQUIRED');
  const assistant=transcript[assistantIndex];
  if(assistant?.type!=='assistant'||assistant.id!==messageID||assistant.time.completed!==undefined||assistantIndex<=inputIndex)throw new ToolRefusal('EXECUTION_CORRELATION_REQUIRED');
  // A new native execution advances busy without clearing the previous idle/outcome.
  if(execution.outcome){
   const idle=transcript[idleIndex],transcriptIdle=idle?.type==='idle'?this.nativeTime(idle.time.created):undefined;
   const sessionIdle=this.nativeTime(execution.time.idle),busy=this.nativeTime((execution.time as {busy?:unknown}).busy),created=this.nativeTime(assistant.time.created);
   if(idle?.type!=='idle'||idle.outcome!==execution.outcome||transcriptIdle===undefined||sessionIdle===undefined||busy===undefined||created===undefined||!(transcriptIdle<=sessionIdle&&sessionIdle<busy&&busy<=created))throw new ToolRefusal('ATTEMPT_TERMINAL');
  }
  // Recheck synchronous authority after the native reads: no await follows these checks.
  this.localAuthority(b,sessionID);
  return b;
 }
 /** Synchronous journal-only authority: owner epoch, current attempt, executable run state, revocation, ownership. */
 private localAuthority(b:Binding,sessionID:string){
  this.config.assertCurrent(b.prepared);this.config.assertExecutable?.(b.prepared);
  if(this.revoked.has(sessionID))throw new Tool.Error({message:'ATTEMPT_REVOKED'});
  if(!this.config.ownsSession(sessionID))throw new Tool.Error({message:'OWNERSHIP_UNAVAILABLE'});
 }
 private async hooks(){
  this.registrations.push(await this.ctx.session.hook('context',async event=>{const b=await this.guard(event.sessionID);if(!b)return;const temperature=this.config.roles?.[b.prepared.spec.role]?.temperature;if(temperature!==undefined)event.options.temperature=temperature;}));
  // Recheck authority at the actual native tool body, after native permission awaits. Never assert new permissions.
  // Preserve native question/form location context; owned children remain denied by the hooks below.
  this.registrations.push(await this.ctx.tool.transform(editor=>{for(const entry of editor.list()){if(['question','form'].includes(String(entry.id)))continue;editor.update(entry.id,tool=>{const execute=tool.execute;tool.execute=async(input,context)=>{
    let binding:Binding|undefined;
    try{binding=await this.executableAuthority(context.sessionID,context.messageID);if(binding?.prepared.spec.isolation&&isolationPushDenied(String(entry.id),input))throw new ToolRefusal('ISOLATION_PUSH_PROHIBITED');}
    catch(error){this.refuseTool(context,String(entry.id),error);}
    // While the tool runs: local authority (owner, attempt, run state, revocation) often; the native re-read, which
    // loads the whole transcript, only every toolFullCheckMs. Stop and pause interrupt the session directly.
    let checking=false,lastFull=Date.now();const timer=binding?setInterval(()=>{if(checking)return;checking=true;const full=Date.now()-lastFull>=adapterTiming().toolFullCheckMs;void (full?this.executableAuthority(context.sessionID,context.messageID).then(()=>{lastFull=Date.now();}):Promise.resolve().then(()=>this.localAuthority(binding,context.sessionID))).catch(async(error)=>{clearInterval(timer);this.interruptionReasons.set(context.sessionID,String(error));await this.ctx.session.interrupt({sessionID:context.sessionID});}).finally(()=>{checking=false;});},adapterTiming().toolCheckMs):undefined;try{return await execute(input,context);}finally{if(timer)clearInterval(timer);}};});}}));
  this.registrations.push(await this.ctx.session.hook('prompt',async event=>{
   if(!this.config.ownsSession(event.sessionID))return;
   const b=await this.guard(event.sessionID);if(!b||![b.prepared.inputId,...this.repairs(b.prepared).map(r=>r.id)].includes(event.messageID)){this.revoked.add(event.sessionID);await this.ctx.session.interrupt({sessionID:event.sessionID});throw new Tool.Error({message:'EXCLUSIVE_INPUT_REQUIRED'});}
  }));
  this.registrations.push(await this.ctx.session.hook('context',async event=>{
   if(this.stopping.has(event.sessionID))throw new Tool.Error({message:'WORKFLOW_FINISHED'});
   // A fast host can request context before prompt() returns the canonical input.
   const pending=this.bindings.get(event.sessionID)?.admission;
   if(pending&&!await pending)throw new Tool.Error({message:'ADMISSION_ABORTED'});
   const b=await this.guard(event.sessionID);if(!b)return;
   const snapshot=this.config.agentSnapshots?.[b.agentID];if(snapshot?.system){const live=(await this.ctx.agent.get({agentID:b.agentID})).data;event.system=event.system.map(part=>part.type==='text'&&live.system&&part.text===live.system?{...part,text:snapshot.system!}:part);}
   for(const name of Object.keys(event.tools))if(this.denied(b.prepared.spec.role,name))delete event.tools[name];
   const plain=b.prepared.spec.outputSchema===undefined;if(!plain)event.system.push({type:'text',text:JSON_INSTRUCTION+(b.prepared.spec.outputSchema!==undefined?'\nRequested JSON Schema: '+canonical(b.prepared.spec.outputSchema):'')});
   // User tier instructions belong only to the per-call user prompt.
   event.system.push({type:'text',text:plain?'Your final text is the workflow return value. Return the requested data directly.':'Return only the JSON object, no prose before or after.'});
   // Pacing needs a clock: without one an agent can stop early or start work it cannot finish.
   if(this.config.resourceSignals!==false){const created=this.nativeTime((await this.ctx.session.get({sessionID:event.sessionID})).time.created);event.system.push({type:'text',text:resourceSignalText({elapsedMs:created===undefined?0:Date.now()-created,stallMs:b.prepared.spec.stallMs??this.config.stallMs??DEFAULT_STALL_MS,toolCalls:this.toolCalls?.get(event.sessionID)??0,maxToolCalls:this.config.maxToolCalls??DEFAULT_MAX_TOOL_CALLS})});}
   if(this.config.problemReports!==false&&PROBLEM_TOOL in event.tools)event.system.push({type:'text',text:PROBLEM_INSTRUCTION});
  }));
  this.registrations.push(await this.ctx.tool.hook('execute.before',async event=>{try{
   const b=await this.executableAuthority(event.sessionID,event.messageID);if(!b)return;
   this.countToolCall(event.sessionID);if((event.input as {persistent?:unknown}|null)?.persistent===true)this.persistent?.add(event.sessionID);if(this.denied(b.prepared.spec.role,event.tool))throw new ToolRefusal('TOOL_PROHIBITED','TOOL_PROHIBITED:'+event.tool);
    // A whole-tool deny in any permission layer (origin, agent, global, run, tier) is enforced here as well: hosts may
    // still run a tool they hid from the model, for example OpenCode 2.4 repairing a direct call to a Code Mode tool.
    // Only a deny covering every resource counts; resource-scoped allows (skill lists, paths) stay with native evaluation.
    if(b.layers.some(layer=>{const last=[...layer].reverse().find(r=>r.action!==DEFAULT_ACTION&&match(event.tool,r.action));return last?.effect==='deny'&&last.resource==='*';}))throw new ToolRefusal('TOOL_PROHIBITED','TOOL_PROHIBITED:'+event.tool);
   const definition=this.config.roles?.[b.prepared.spec.role];
   // Native skill input is {id}; permission resources carry that same ID.
   if(event.tool==='skill'&&definition?.skills){const id=(event.input as {id?:unknown}|null)?.id;if(typeof id!=='string'||!id.length||!listed(id,definition.skills))throw new ToolRefusal('SKILL_PROHIBITED','SKILL_PROHIBITED: '+(typeof id==='string'&&id.length?JSON.stringify(id):'<missing or invalid id>')+'; configured skills: '+JSON.stringify(definition.skills));}
   if(b.prepared.spec.isolation&&isolationPushDenied(event.tool,event.input))throw new ToolRefusal('ISOLATION_PUSH_PROHIBITED');
   // Independent deny before native effects, including Code Mode nested dispatch.
   // Native permission approval may have waited while prompt, stop or ownership changed.
   await this.executableAuthority(event.sessionID,event.messageID);
  }catch(error){this.refuseTool(event,event.tool,error);}}));
  this.registrations.push(await this.ctx.permission.hook('evaluate',async event=>{
   // Ultracode's own cleanup of its finished agents never prompts; an explicit deny still wins.
   if(event.action===INTERRUPT_TOOL&&event.effect==='ask'&&event.sessionID===this.cleanupSession()&&event.resources.length>0&&event.resources.every(id=>this.stopping.has(id))){event.effect='allow';return;}
   const b=await this.guard(event.sessionID);if(!b)return;
   if(this.denied(b.prepared.spec.role,event.action,event.action)){event.effect='deny';return;}
   const definition=this.config.roles?.[b.prepared.spec.role];if(event.action==='skill'&&definition?.skills&&(!event.resources.length||event.resources.some(resource=>!resource.length||!listed(resource,definition.skills??[])))){event.effect='deny';return;}
   const resources=['read','edit'].includes(event.action)?event.resources.map(resource=>resolve((b.identity as {workspace:string}).workspace,resource)):event.resources;event.effect=intersect(event.effect,event.action,resources,b.layers);
  }));
 }
 private resumeQueued(sessionID:string){return this.ctx.session.interrupt({sessionID,resume:true} as Parameters<Context['session']['interrupt']>[0]);}
 private cleanupSession(){return this.config.parent??this.config.origin;}
 /** OpenCode 2.7 holds a subagent report until its whole tree has no background commands, so a server an agent forgot
  * would hold the finished workflow's result back from the lead. A host holds reports exactly when its shell tool offers
  * the persistent option; on any other host every command is left alone. */
 async stopLeftovers(){
  if(this.config.stopLeftoverCommands===false||this.suspended)return;
  // Commands started with persistent:true are meant to outlive the agent; the host can only stop all of a session's
  // commands. Calls made before a restart were not seen here, so any mention of the option keeps those sessions' commands.
  const ids=[...this.bindings].filter(([id,b])=>b.ranTools&&!this.persistent.has(id)&&(this.created.has(id)||!b.mentionsPersistent)).map(([id])=>id);if(!ids.length)return;
  const list=(this.ctx.tool as {list?:()=>Promise<readonly {id:string;input?:{fields?:object;properties?:object};execute(input:unknown,context:unknown):Promise<unknown>}[]>}).list;
  const tools=await list?.()??[],tool=tools.find(entry=>entry.id===INTERRUPT_TOOL),shell=tools.find(entry=>entry.id==='shell')?.input;if(!tool||!('persistent' in (shell?.fields??shell?.properties??{})))return;
  const signal=AbortSignal.timeout(10_000),expired=new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
  await Promise.race([expired,Promise.allSettled(ids.map(async sessionID=>{
   this.stopping.add(sessionID);
   await tool.execute({sessionID},{sessionID:this.cleanupSession(),agent:'ultracode',messageID:'msg_'+randomUUID(),id:'call_'+randomUUID(),signal,progress:async()=>{}});
   // The interrupt leaves the stopped command's notice queued on a silenced session, which also holds the report. Resume
   // so the notice is consumed; the context hook refuses the turn before it reaches a model.
   await this.resumeQueued(sessionID);await this.ctx.session.wait?.({sessionID},{signal});
  }))]);
 }
 private verify(session:Session,b:Binding){
  if(session.id!==b.prepared.sessionId||session.parentID!==((b.identity as {detached:boolean}).detached?undefined:(b.identity as {parent?:string}).parent??b.origin.id)||session.agent!==b.agentID||session.location?.directory!==((b.identity as {detached:boolean;placed?:boolean}).detached||(b.identity as {placed?:boolean}).placed?(b.identity as {workspace:string}).workspace:originDirectory(this.ctx,b.origin))||digest(session.metadata?.ultracode??null)!==digest(b.identity))throw Error('NATIVE_IDENTITY_CONFLICT');
  const actual=session.permissions??[];if(actual.length<b.sessionRules.length||digest(actual.slice(0,b.sessionRules.length))!==digest(b.sessionRules))throw Error('NATIVE_PERMISSION_PREFIX_CONFLICT');
  const recorded=session.metadata?.ultracodePermissions as {rules?:Rule[]}|undefined;const expected=b.observedRules??recorded?.rules;if(!b.permissionPending&&expected&&digest(actual)!==digest(expected))throw Error('NATIVE_PERMISSION_SUFFIX_DRIFT');
  if(!b.observedRules){b.observedRules=structuredClone(actual);b.layers.push(b.observedRules.slice(b.sessionRules.length));}else if(b.permissionPending&&digest(actual)!==digest(b.observedRules)){b.observedRules.splice(0,b.observedRules.length,...structuredClone(actual));b.layers[b.layers.length-1]=b.observedRules.slice(b.sessionRules.length);}
  if(!session.model||session.model.providerID!==b.model.providerID||session.model.id!==b.model.id||(session.model.variant??'default')!==(b.model.variant??'default'))throw Error('NATIVE_MODEL_CONFLICT');
 }
 async create(p:Prepared,signal:AbortSignal):Promise<Attempt>{
  let b:Binding;try{if(this.suspended)throw Error('SERVICE_SUSPENDED');b=await this.bind(p);if(signal.aborted||this.suspended)throw Error('ADMISSION_ABORTED');}catch(error){throw new CreationNotStarted(error);}
  try{
  // Creation uncertainty begins here: the native create request may now reach the host.
  this.config.assertDispatch?.(p);
  const session=await this.ctx.session.create({id:p.sessionId,title:p.spec.label,...((b.identity as {detached:boolean}).detached?{}:{parentID:this.config.parent??this.config.origin}),agent:b.agentID,model:b.model,location:{directory:(b.identity as {workspace:string}).workspace},metadata:{...b.origin.metadata,ultracode:b.identity,workflow:{unitId:p.attemptId}},permissions:b.sessionRules});
  b.permissionPending=true;this.verify(session,b);this.created?.add(p.sessionId);this.config.assertCurrent(p);
  await this.ctx.session.update({sessionID:p.sessionId,metadata:{...session.metadata,ultracodePermissions:{rules:b.observedRules??[],appended:(b.observedRules??[]).slice(b.sessionRules.length)}}});
  if(this.suspended)throw Error('SERVICE_SUSPENDED');if(signal.aborted){await this.ctx.session.interrupt({sessionID:p.sessionId});throw Error('ADMISSION_ABORTED_AFTER_CREATE');}
  this.config.assertDispatch?.(p);
  // A duplicate prompt can return the original inbox item without starting the loop.
  const text=agentPrompt(p,this.config.prompts?.[p.spec.role]??this.config.prompts?.writer);
  let release!:(accepted:boolean)=>void;
  b.admission=new Promise<boolean>(resolve=>{release=resolve;});
  try{
   const admission=await this.ctx.session.prompt({sessionID:p.sessionId,id:p.inputId,text,resume:true,metadata:{ultracodeAttempt:p.attemptId}});
   if(admission.id!==p.inputId||digest(admission.payload.text)!==digest(text))throw Error('CANONICAL_ADMISSION_MISMATCH');
   const admittedSession=await this.ctx.session.get({sessionID:p.sessionId});this.verify(admittedSession,b);b.permissionPending=false;
   await this.ctx.session.update({sessionID:p.sessionId,metadata:{...admittedSession.metadata,ultracodePermissions:{rules:b.observedRules??[],appended:(b.observedRules??[]).slice(b.sessionRules.length)}}});
   this.config.assertCurrent(p);
   if(this.suspended)throw Error('SERVICE_SUSPENDED');
   if(signal.aborted)throw Error('ADMISSION_ABORTED_AFTER_CREATE');
   this.config.assertDispatch?.(p);
   this.admitted.add(p.sessionId);
   release(true);
  }catch(error){release(false);throw error;}
  const attempt=this.attempt(b);if(signal.aborted&&!this.suspended)await attempt.interrupt();return attempt;
  }catch(error){if(!this.suspended)try{this.config.assertCurrent(p);await this.ctx.session.interrupt({sessionID:p.sessionId});}catch{/* stale local cleanup cannot control a new native owner */}throw error;}
 }
 private repairs(p:Prepared,error?:string){this.config.outputRepairs?.(p,error);return this.config.continuations?.(p)??[...(this.config.outputRepairs?.(p)??[]),...(this.config.restartContinuation?.(p)??[])];}
 private repairing=new Map<string,Promise<void>>();
 private clearIdleProof(sessionID:string){const wait=this.idleWaits?.get(sessionID);if(wait){wait.abort.abort();this.idleWaits.delete(sessionID);}}
 private async repair(p:Prepared,entry:{id:string;text:string}){
  const existing=this.repairing.get(entry.id);if(existing)return existing;
  const work=this.schedule(p,entry).then(async()=>{
   await this.guard(p.sessionId);this.recoveryAuthority(p);this.config.assertDispatch?.(p);
  });
  this.repairing.set(entry.id,work);try{await work;}finally{this.repairing.delete(entry.id);}
 }
 /** Retry the stable input without duplicating it. A host may deduplicate without waking. */
 private async schedule(p:Prepared,entry:{id:string;text:string}){
  await this.guard(p.sessionId);this.recoveryAuthority(p);
  if(this.suspended)throw Error('SERVICE_SUSPENDED');
  this.clearIdleProof(p.sessionId);
  this.config.assertDispatch?.(p);
  await this.ctx.session.prompt({sessionID:p.sessionId,id:entry.id,text:entry.text,resume:true,metadata:{ultracodeAttempt:p.attemptId}});
 }
 async continueLimit(p:Prepared,entry:{id:string;text:string}):Promise<Attempt>{const b=await this.bind(p);this.observations.delete(p.sessionId);await this.repair(p,entry);return this.attempt(b);}
 private toolOutcomeUnknown(usage:Usage|null):Outcome{return {ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',message:'Native tool settlement could not be established within the recovery window. Tool effects may have occurred; inspect and reconcile them before retrying. No automatic replay or replacement is safe.',retryable:false,outcomeCertainty:'unknown'},usage};}
 private contradictoryOutcome(error:unknown):Outcome|undefined{if(/CONTRADICTORY_TERMINAL/.test(String(error)))return {ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',message:'Contradictory native terminal evidence; Tool effects may have occurred. No automatic replay or replacement is safe.',retryable:false,outcomeCertainty:'unknown'},usage:null};}
 private nativeTime(value:unknown):number|undefined{const n=typeof value==='number'?value:(value as {epochMilliseconds?:unknown}|undefined)?.epochMilliseconds;return typeof n==='number'&&Number.isFinite(n)?n:undefined;}
 async inspect(p:Prepared,readOnly=false){
  const state=await this.inspectNative(p,readOnly);this.continuationProgress??=new Map();
  const current=state.continuationProgress,previous=this.continuationProgress.get(p.sessionId);
  if(current){if(previous?.input===current.input&&previous.progress!==current.progress){this.admitted??=new Set();this.admitted.add(p.sessionId);const wait=this.idleWaits?.get(p.sessionId);wait?.abort.abort();this.idleWaits?.delete(p.sessionId);}this.continuationProgress.set(p.sessionId,current);}
  const recovered=this.config.autoResume===true&&!this.admitted?.has(p.sessionId);
  const recoveryTools=(state.reconnectBlocked||recovered&&!!(state.interruptedTurn||state.unresolvedTools))&&!this.revoked.has(p.sessionId);
  const continuation=recovered&&!recoveryTools?this.config.restartContinuation?.(p).at(-1):undefined;
  const signature=recoveryTools?digest(['interrupted-tools',state.interruptedTurn??p.inputId]):continuation?digest(['restart-continuation',continuation.id]):digest([state.session.outcome??null,state.session.time?.idle??null,state.idleCurrent??false,state.progress??null,state.usage]);const now=Date.now();let observation=this.observations.get(p.sessionId);
  if(!observation||observation.signature!==signature){observation={signature,since:now,polls:0};this.observations.set(p.sessionId,observation);}observation.polls=Math.min(observation.polls+1,1000000);
  // Record the original uncertain-turn deadline BEFORE native activity/terminal proof.
  if((recoveryTools||continuation)&&!state.value&&this.config.recoveryObservation)observation.since=this.config.recoveryObservation(p,signature,observation.since);
  const nativeWait=state.permissions.length>0||(!!state.retry&&state.retry.at>now-60000);
  const recoverRefusal=this.config.autoResume===true&&this.config.resumeInterruptedTools!==false;
  const inactive=recoveryTools&&!nativeWait&&(!state.reconnectBlocked||recoverRefusal)?await this.nativeInactive(p,signature):undefined;
  const waiting=nativeWait||(recoveryTools?inactive===false:(state.unresolvedTools&&!state.staleTools)||(!state.idleCurrent&&state.runningTools));
  if(waiting&&!recoveryTools)observation.since=now;
  const unchangedMs=Math.min(now-observation.since,86400000),expired=!state.value&&!waiting&&unchangedMs>=(p.spec.stallMs??this.config.stallMs??600000);
  const uncertainTools=state.reconnectBlocked||state.silentReconnect||state.staleTools||recoveryTools||(this.config.autoResume===true&&(this.config.restartContinuation?.(p).length??0)>0&&state.activity.length>0);
  return {...state,inactive,value:expired&&uncertainTools?this.toolOutcomeUnknown(state.usage):state.value,stalled:expired&&!uncertainTools,...(!state.value&&unchangedMs>=30000?{diagnostic:{code:'SETTLEMENT_NO_PROGRESS',polls:observation.polls,unchangedMs,suspended:this.suspended,outcome:state.session.outcome??null}}:{})};
 }
 private async inspectNative(p:Prepared,readOnly=false){
  const b=await this.bind(p);let session=await this.ctx.session.get({sessionID:p.sessionId});this.verify(session,b);
  await this.guard(p.sessionId);
  let messages=await this.transcript(p.sessionId);
  // The two reads are not atomic: a turn that settles between them pairs the previous outcome with the new idle.
  // Only a mismatch that survives fresh reads is contradictory evidence.
  for(let i=0;i<2;i++){const last=messages.filter(m=>m.type==='idle').at(-1);if(!session.outcome||last?.type!=='idle'||!last.outcome||last.outcome===session.outcome)break;session=await this.ctx.session.get({sessionID:p.sessionId});this.verify(session,b);messages=await this.transcript(p.sessionId);}
  // Stall progress: any change to assistant output or idle records.
  const progress=fingerprint(messages.filter(m=>m.type==='assistant'||m.type==='idle'));
  // The host's own provider retry (rate limit, overload) holds an unfinished turn until retry.at; it is waiting, not silent.
  const pending=messages.at(-1);const native=pending?.type==='assistant'&&!pending.time.completed?(pending as {retry?:{attempt?:unknown;at?:unknown;error?:{type?:unknown;message?:unknown;status?:unknown}}}).retry:undefined;
  const retry=native&&typeof native.at==='number'?{attempt:Number(native.attempt)||0,at:native.at,reason:String(native.error?.message??native.error?.type??'provider retry').slice(0,512),...(typeof native.error?.status==='number'?{status:native.error.status}:{})}:undefined;
  const users=messages.filter(m=>m.type==='user');
  const input=users.find(m=>m.id===p.inputId);
  if(users.length===0&&!session.outcome)return {progress,retry,session,permissions:await this.ctx.permission.list({sessionID:p.sessionId}),activity:[],usage:null,value:undefined};
  const repairs=this.repairs(p);const expected=[{id:p.inputId,text:agentPrompt(p,this.config.prompts?.[p.spec.role]??this.config.prompts?.writer)},...repairs];
  if(!input||input.type!=='user'||users.length>expected.length||users.some((m,i)=>m.id!==expected[i]?.id||(m.type==='user'&&fingerprint(m.text)!==fingerprint(expected[i]!.text)&&!(i===0&&fingerprint(m.text)===fingerprint(p.spec.prompt)))))throw Error('INPUT_CORRELATION_UNKNOWN');
  const permissions=await this.ctx.permission.list({sessionID:p.sessionId});
  const types=messages.map(m=>m.type),latestUser=types.lastIndexOf('user'),latestIdle=types.lastIndexOf('idle'),latestAssistant=types.lastIndexOf('assistant');
  // Inputs steered into a busy loop belong to the same turn; only a preceding idle separates history.
  const restartInput=latestUser>0&&(this.config.restartContinuation?.(p).some(entry=>entry.id===messages[latestUser]?.id)??false);
  const turnStart=restartInput?latestUser-1:latestUser>0?types.lastIndexOf('idle',latestUser-1):-1;
  const turn=messages.slice(turnStart+1),assistants=turn.filter(m=>m.type==='assistant');
  const continuationProgress=restartInput&&assistants.length?{input:messages[latestUser]!.id,progress:fingerprint(assistants)}:undefined;
  const activity=messages.flatMap(m=>m.type==='assistant'?m.content.filter(c=>c.type==='tool'):[]);
  b.ranTools=activity.length>0;b.mentionsPersistent=activity.some(t=>(JSON.stringify(t.state.input)??'').includes('persistent'));
  const turnActivity=assistants.flatMap(m=>m.content.filter(c=>c.type==='tool'));
  const turnUnfinished=turnActivity.some(t=>!['completed','error'].includes(t.state.status));
  const runningTools=turnUnfinished;
  const usage=nativeUsage(messages.filter(m=>m.type==='assistant'));
  const idle=messages[latestIdle];
  // An old idle/outcome cannot retire a newer input or assistant step.
  const idleTime=idle?.type==='idle'?this.nativeTime(idle.time.created):undefined,sessionIdle=this.nativeTime(session.time.idle),inputTime=this.nativeTime(messages[latestUser]?.time.created);
  const activityTimes=assistants.flatMap(m=>[m.time.created,m.time.completed,...m.content.flatMap(c=>c.type==='tool'?[c.time.created,c.time.ran,c.time.completed]:[])]).map(t=>this.nativeTime(t));
  const terminalCurrent=latestIdle>latestUser&&latestIdle>latestAssistant&&!!session.outcome&&idle?.type==='idle'&&terminalConsistent(session.outcome,idle.outcome,false,0);
  // Exact host timestamps are required only to retire unfinished tools, not normal completed turns.
  const idleCurrent=terminalCurrent&&idleTime!==undefined&&sessionIdle===idleTime&&inputTime!==undefined&&inputTime<=idleTime&&activityTimes.every(t=>t===undefined||t<=idleTime);
  // Keep transcript-wide unfinished protection except for a proven later completed terminal turn.
  const final=assistants.at(-1),latestFinal=messages.slice(latestUser+1).includes(final!);
  const historicalSettled=terminalCurrent&&session.outcome==='succeeded'&&!!final?.time.completed&&latestFinal&&!turnUnfinished;
  const unfinished=!historicalSettled&&activity.some(t=>!['completed','error'].includes(t.state.status));
  const unresolvedTools=terminalCurrent&&unfinished,staleTools=idleCurrent&&unfinished;
  const interruptedTurn=restartInput&&assistants.some(m=>messages.indexOf(m)>latestUser&&!m.time.completed)?fingerprint([p.inputId,messages[latestUser]?.id,'continuation',assistants.filter(m=>!m.time.completed).map(m=>m.id)]):assistants.some(m=>messages.indexOf(m)>latestUser&&m.content.some(c=>c.type==='tool'&&!['completed','error'].includes(c.state.status)))?fingerprint([p.inputId,messages[latestUser]?.id,assistants.flatMap(m=>m.content.flatMap((c,i)=>c.type==='tool'&&!['completed','error'].includes(c.state.status)?[[m.id,i,c.name]]:[]))]):undefined;
  // Match the host's structured error, not diagnostic prose that may just quote our marker.
  const terminalError=idle?.type==='idle'?idle.error??(latestFinal?final?.error:undefined):undefined;
  if(terminalCurrent&&session.outcome==='failed'&&reconnectRefusal(terminalError)){
   const turn=interruptedTurn??fingerprint([p.inputId,messages[latestUser]?.id,OWNED_CHILD_RECONNECT_BLOCKED]);
   return {progress,retry,session,permissions,activity,usage,idleCurrent,unresolvedTools,staleTools,interruptedTurn:turn,runningTools,reconnectBlocked:true,value:undefined};
  }
  // Historical unresolved effects require native idle proof before a restart-only continuation.
  if(unresolvedTools)return {progress,retry,session,permissions,activity,usage,idleCurrent,unresolvedTools,staleTools,interruptedTurn,runningTools,value:undefined};
  if(users.length<expected.length&&!permissions.length&&!retry&&!runningTools&&!this.revoked.has(p.sessionId)&&!readOnly&&this.dispatchAllowed(p)){await this.repair(p,expected[users.length]!);return {progress,retry,session,permissions,activity,usage,runningTools,value:undefined};}
  // A silent restart input does not clear the preceding turn's refusal.
  const previousUser=restartInput?types.lastIndexOf('user',latestUser-1):-1,previousFinal=messages[latestAssistant];
  const silentReconnect=restartInput&&latestIdle>Math.max(previousUser,latestAssistant)&&latestIdle<latestUser&&idle?.type==='idle'&&idle.outcome==='failed'&&reconnectRefusal(idle.error??(latestAssistant>previousUser&&previousFinal?.type==='assistant'?previousFinal.error:undefined));
  if(!terminalCurrent||unfinished||permissions.length||users.length<expected.length)return {progress,retry,session,permissions,activity,usage,idleCurrent,unresolvedTools,staleTools,interruptedTurn,runningTools,continuationProgress,silentReconnect,value:undefined};
  let value:Outcome;let rawOutput="";
  const finalTurn=messages.slice(latestUser+1);
  const limit=classifyLimit(settledProviderError(undefined,finalTurn),b.model.providerID,b.model.id,this.config.limitWaitCount?.()??0);
  // Refusal settlement uses the last admitted input, not the wider recovery window above.
  const refusal=session.outcome==='succeeded'&&!limit&&this.config.failOnRefusedTools!==false?this.finalRefusal(finalTurn,b.refusals):undefined;
  if(session.outcome!=='succeeded'||limit){value={ok:false,error:{code:limit?'PROVIDER_LIMIT':'NATIVE_'+session.outcome!.toUpperCase(),message:this.interruptionReasons.get(p.sessionId)??limit?.message??nativeFailureReason(session,messages),...(limit?{limit}:{}),retryable:false,outcomeCertainty:'known_terminal'},usage};}
  else if(refusal)value={ok:false,error:{code:'AGENT_TOOLS_REFUSED',message:refusal,retryable:false,outcomeCertainty:'known_terminal'},usage};
  else {try{
   if(!final||!final.time.completed)throw Error('FINAL_RESPONSE_MISSING');
   const text=final.content.filter(c=>c.type==='text').map(c=>c.type==='text'?c.text:'').join('');rawOutput=text;
   const plain=p.spec.outputSchema===undefined;value={ok:true,output:plain?text:parseAgentOutput(text,p.spec.outputSchema),usage};
  }catch(e){value={ok:false,error:{code:'OUTPUT_INVALID',message:e instanceof Error?e.message:String(e),output:rawOutput.slice(0,16384),retryable:false,outcomeCertainty:'known_terminal'},usage};}}
  if(!readOnly&&!value.ok&&value.error.code==='OUTPUT_INVALID'&&!this.revoked.has(p.sessionId)&&repairs.length<2&&this.config.outputRepairs&&this.dispatchAllowed(p)){
   const next=this.repairs(p,value.error.message).at(-1)!;await this.repair(p,next);return {progress,retry,session,permissions,activity,usage,value:undefined};
  }
  return {progress,retry,session,permissions,activity,usage,continuationProgress,value};
 }
 private finalRefusal(messages:Awaited<ReturnType<Context['session']['context']>>,refusals?:Map<string,string>){
  const refused=new Set<string>();
  for(const m of messages){if(m.type!=='assistant')continue;for(const c of m.content){
   if(c.type!=='tool')continue;
   if(c.state.status!=='error'||c.executed===true)return;
   // Native 'aborted' and 'tool.execution' are not permission-specific.
   const code=refusals?.get(toolCallKey(m.id,c.id,c.name))??(c.state.error?.type==='permission.rejected'?'PERMISSION_REJECTED':undefined);
   if(!code)return;
   refused.add(c.name.slice(0,80)+' ('+code+')');
  }}
  if(refused.size)return 'All tool calls in the final turn were refused: '+[...refused].slice(0,6).join(', ')+(refused.size>6?', …':'');
 }
 private async readOnlyRecovery(p:Prepared){return mutationActions.every(action=>this.denied(p.spec.role,action));}
 async retireReadOnly(p:Prepared):Promise<'confirmed'|'unknown'>{if(!await this.readOnlyRecovery(p))return 'unknown';const answer=await this.interruptPrepared(p);if(answer==='confirmed')this.releaseTranscript(p.sessionId);return answer;}
 private attempt(b:Binding):Attempt{
  let stopped=false;let confirmed:Outcome|undefined;
  // Each inspection reads and fingerprints the whole transcript. Back off from pollMs to maxPollMs while the
  // settlement-relevant state (outcome, idle, pending permissions, provider retry) is unchanged; reset on a change.
  let delay=0,seen:string|undefined;
  const result=(async():Promise<Outcome>=>{while(!stopped&&!this.suspended){try{const state=await this.inspect(b.prepared);if(state.value)return state.value;if(!state.stalled&&state.interruptedTurn&&await this.resumeInterruptedTools(b.prepared,state)){delay=0;seen=undefined;continue;}if(state.stalled)return {ok:false,error:{code:'AGENT_STALLED',message:'No native output within the stall window',retryable:false,outcomeCertainty:'known_terminal'},usage:state.usage};
    const shape=JSON.stringify([state.session?.outcome??null,state.session?.time?.idle??null,state.permissions?.length??0,!!state.retry]);const timing=adapterTiming();delay=shape===seen?Math.min(Math.max(delay*2,timing.pollMs),timing.maxPollMs):timing.pollMs;seen=shape;
   }catch(e){return nativeHistoryFailure(e)??this.contradictoryOutcome(e)??{ok:false,error:{code:'RECONCILIATION_UNKNOWN',message:this.interruptionReasons.get(b.prepared.sessionId)??String(e),retryable:false,outcomeCertainty:'unknown'},usage:null};}await Bun.sleep(delay||adapterTiming().pollMs);}return confirmed??{ok:false,error:{code:'SETTLEMENT_UNKNOWN',message:this.interruptionReasons.get(b.prepared.sessionId)??'Native settlement not confirmed after interruption',retryable:false,outcomeCertainty:'unknown'},usage:null};})();
  return {result,interrupt:async()=>{try{this.config.assertCurrent(b.prepared);}catch{stopped=true;return 'unknown';}this.revoked.add(b.prepared.sessionId);await this.ctx.session.interrupt({sessionID:b.prepared.sessionId});for(let i=0;i<adapterTiming().interruptAttempts;i++){try{const state=await this.inspect(b.prepared);if(state.value){confirmed=state.value;stopped=true;return 'confirmed';}}catch{break;}await Bun.sleep(adapterTiming().pollMs);}stopped=true;return 'unknown';}};
 }
 private dispatchAllowed(p:Prepared){try{this.config.assertDispatch?.(p);return true;}catch(error){if(progressionError(error))return false;throw error;}}
 private recoveryAuthority(p:Prepared){
  this.config.assertCurrent(p);this.config.assertExecutable?.(p);
  if(this.suspended||this.revoked.has(p.sessionId)||!this.config.ownsSession(p.sessionId))throw Error('RESTART_RECOVERY_NOT_EXECUTABLE');
 }
 private async waitInactive(p:Prepared,key:string){
  if(typeof this.ctx.session.wait!=='function')return undefined;
  this.idleWaits??=new Map();let wait=this.idleWaits.get(p.sessionId);
  if(wait?.key!==key||wait.status==='error'){wait?.abort.abort();const abort=new AbortController();
   const next={key,abort,status:'pending' as 'pending'|'idle'|'error',result:undefined as unknown as Promise<boolean|undefined>};
   next.result=Promise.resolve().then(()=>this.ctx.session.wait({sessionID:p.sessionId},{signal:abort.signal})).then(()=>{next.status='idle';return true;},()=>{next.status='error';return undefined;});
   this.idleWaits.set(p.sessionId,next);wait=next;
  }
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   // A pending supported wait is a live-loop wait, not a missing/rejected capability.
   // Retain one request per episode; the budget bounds this poll, never cancels native work.
   const pending=new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),Math.min(adapterTiming().pollMs,1000));});
   const result=await Promise.race([wait.result,pending]);this.recoveryAuthority(p);if(wait.status!=='pending'&&this.idleWaits.get(p.sessionId)===wait)this.idleWaits.delete(p.sessionId);return result;
  }finally{if(timer!==undefined)clearTimeout(timer);}
 }
 private async nativeInactive(p:Prepared,key=p.inputId){
  const session=this.ctx.session as Context['session']&{active?:()=>Promise<unknown>};
  if(typeof session.active!=='function')return this.waitInactive(p,key);
  let active:unknown;try{active=await session.active();}catch{return this.waitInactive(p,key);}
  this.recoveryAuthority(p);
  // Public session.active is a complete map of foreground drains, never a persisted status.
  if(!active||typeof active!=='object'||Array.isArray(active)||Object.values(active).some(v=>!v||typeof v!=='object'||(v as {type?:unknown}).type!=='running'))return this.waitInactive(p,key);
  return !Object.hasOwn(active,p.sessionId);
 }
 private async resumeInterruptedTools(p:Prepared,state:Awaited<ReturnType<OpenCodeAdapter['inspect']>>){
  this.recoveringTools??=new Map();const existing=this.recoveringTools.get(p.sessionId);if(existing)return existing;
  const work=this.resumeInterruptedTurn(p,state);this.recoveringTools.set(p.sessionId,work);
  try{return await work;}finally{if(this.recoveringTools.get(p.sessionId)===work)this.recoveringTools.delete(p.sessionId);}
 }
 private async resumeInterruptedTurn(p:Prepared,state:Awaited<ReturnType<OpenCodeAdapter['inspect']>>){
  if(!this.config.autoResume||this.config.resumeInterruptedTools===false||!this.config.restartContinuation||!state.interruptedTurn||state.inactive!==true||state.permissions.length||state.retry||state.value)return false;
  const turn=state.interruptedTurn,progress=state.progress;
  this.recoveryAuthority(p);
  // Recovery never interrupts: read-only native foreground-drain snapshots are the only inactivity proof.
  const before=await this.inspect(p,true);this.recoveryAuthority(p);
  if(before.inactive!==true||before.interruptedTurn!==turn||before.progress!==progress||before.permissions.length||before.retry||before.value)return false;
  const after=await this.inspect(p,true);this.recoveryAuthority(p);
  if(after.inactive!==true||after.interruptedTurn!==turn||after.progress!==progress||after.permissions.length||after.retry||after.value)return false;
  if(!this.dispatchAllowed(p))return false;
  const entry=this.config.restartContinuation(p,true,turn).at(-1);if(!entry)return false;
  await this.repair(p,entry);return true;
 }
 async reconcile(p:Prepared):Promise<Reconciliation>{
  try{
   let state=await this.inspect(p,true);
   this.recoveryAuthority(p);
   if(state.unresolvedTools||state.runningTools||state.interruptedTurn){if(await this.resumeInterruptedTools(p,state))return {status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};return state.value?{status:'failed',value:state.value}:{status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};}
   state=await this.inspect(p);
   if(state.reconnectBlocked||state.unresolvedTools)return state.value?{status:'failed',value:state.value}:{status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};
   if(state.permissions.length||state.retry||(!state.idleCurrent&&state.runningTools))return {status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};
   // Existing effects remain observable; a blocked roadmap never schedules another native turn.
   if(!this.dispatchAllowed(p))return state.value?{status:state.value.ok?'completed':'failed',value:state.value}:{status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};
   // An admitted continuation survives another reboot, even after native orphan terminalization.
   const pendingToolContinuation=this.repairs(p).at(-1);
   if(!state.value&&pendingToolContinuation){await this.guard(p.sessionId);this.recoveryAuthority(p);await this.schedule(p,pendingToolContinuation);return {status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};}
   if(this.suspended)throw Error('SERVICE_SUSPENDED');
   if(state.value&&!state.value.ok&&state.value.error.code==='PROVIDER_LIMIT')return {status:'running',attempt:this.attempt(this.bindings.get(p.sessionId)!)};
   const interrupted=this.config.autoResume&&state.value&&!state.value.ok&&/NATIVE_(INTERRUPTED|CANCELLED|FAILED)/.test(state.value.error.code);
   if(state.value&&(state.value.ok||!interrupted))return {status:state.value.ok?'completed':'failed',value:state.value};
   if(await this.readOnlyRecovery(p)){if(await this.retireReadOnly(p)!=='confirmed')throw Error('Read-only interruption not confirmed');return {status:'rerun-read-only',reason:'Interrupted read-only attempt retired before fresh-session retry.'};}
   const b=this.bindings.get(p.sessionId)!;
   if(this.config.restartContinuation){
    await this.guard(p.sessionId);this.recoveryAuthority(p);
    if(state.permissions.length)return {status:'running',attempt:this.attempt(b)};
    // An admitted continuation is not proof of a live agent loop: schedule it again. The stall window is the backstop.
    const pending=this.repairs(p).at(-1);
    if(pending&&!state.value){await this.schedule(p,pending);return {status:'running',attempt:this.attempt(b)};}
    if(!this.dispatchAllowed(p))return state.value?{status:state.value.ok?'completed':'failed',value:state.value}:{status:'running',attempt:this.attempt(b)};
    const entry=this.config.restartContinuation(p,true).at(-1);if(!entry){if(!state.value)return {status:'running',attempt:this.attempt(b)};throw Error('Restart continuation unavailable');}
    await this.repair(p,entry);return {status:'running',attempt:this.attempt(b)};
   }
   return {status:'unknown'};
  }catch(error){const failure=nativeHistoryFailure(error)??this.contradictoryOutcome(error);if(failure)return {status:'failed',value:failure};try{this.recoveryAuthority(p);}catch{return {status:'unknown'};}
   const again=await this.inspect(p,true).catch(error=>nativeHistoryFailure(error));if(again&&'ok' in again)return {status:'failed',value:again};
   const unresolved=!again||again.unresolvedTools||again.activity.some(t=>!['completed','error'].includes(t.state.status));try{this.recoveryAuthority(p);}catch{return {status:'unknown'};}if(!unresolved&&this.dispatchAllowed(p)&&this.config.autoResume&&await this.readOnlyRecovery(p).catch(()=>false)&&await this.retireReadOnly(p)==='confirmed')return {status:'rerun-read-only',reason:String(error)};return {status:'unknown'};}
 }
 /** Safe control-wrapper seam: inspection may await; authority is rechecked before the effect. */
 async interruptPrepared(p:Prepared):Promise<'confirmed'|'unknown'>{
  try{
   this.config.assertCurrent(p);this.revoked.add(p.sessionId);
   let staleTools=false;try{staleTools=!!(await this.inspect(p,true)).unresolvedTools;}catch(error){staleTools=!!nativeHistoryFailure(error)||/CONTRADICTORY_TERMINAL/.test(String(error));/* Identity upgrades may prevent inspection; durable ownership still permits stopping the old session. */}
   this.config.assertCurrent(p);if(!this.config.ownsSession(p.sessionId))return 'unknown';
   this.revoked.add(p.sessionId);
   // No await between the authoritative durable check and invoking native interruption.
   const answer=await Promise.race([this.ctx.session.interrupt({sessionID:p.sessionId}),Bun.sleep(5000).then(()=>undefined)]);if(answer?.interrupted===false)return 'confirmed';
   // Persisted outcome/idle cannot confirm retirement of contradictory unfinished tools.
   if(staleTools)return 'unknown';
   for(let i=0;i<adapterTiming().interruptAttempts;i++){if(this.ctx.session.get){const session=await this.ctx.session.get({sessionID:p.sessionId});if(session.outcome){this.config.assertCurrent(p);return 'confirmed';}}else if((await this.inspect(p)).value){this.config.assertCurrent(p);return 'confirmed';}await Bun.sleep(adapterTiming().pollMs);}
  }catch(error){if(/NotFound/.test(String((error as {name?:string}).name)))return 'confirmed';}
  return 'unknown';
 }
 /** One stable synthetic delivery; resume:false cannot recursively wake orchestration. */
 async deliverCompletion(sessionID:string,id:string,value:JSONValue){
  if(sessionID!==this.config.origin||!id.startsWith('msg_'))throw Error('DELIVERY_IDENTITY_INVALID');
  await this.ctx.session.synthetic({sessionID,id,text:canonical(value),resume:false,metadata:{ultracodeDelivery:id}});
  const history=await this.ctx.session.context({sessionID});const found=history.filter(m=>m.id===id);
  if(found.length&&!(found.length===1&&found[0].type==='synthetic'&&found[0].text===canonical(value)))throw Error('DELIVERY_CONFLICT');
 }
 capabilities(){return {host:this.ctx.app.version,roles:['reader','writer','reviewer','verifier'],worktrees:false,patch:false,unknownTools:'role-and-user-permissions',readerShell:'deny-by-default-configurable',inheritOriginPermissions:this.config.inheritOriginPermissions===true,externalProcesses:'Native shell is permissioned, not OS isolated; detached effects may remain uncertain'};}
 async close(){this.closed=true;this.transcripts?.clear();for(const wait of this.idleWaits?.values()??[])wait.abort.abort();this.idleWaits?.clear();if(!this.suspended)for(const b of this.bindings.values()){try{this.config.assertCurrent(b.prepared);}catch{continue;}this.revoked.add(b.prepared.sessionId);await (this.stopping?.has(b.prepared.sessionId)?this.resumeQueued(b.prepared.sessionId):this.ctx.session.interrupt({sessionID:b.prepared.sessionId})).catch(()=>{});}for(const release of this.authorizations.values())release();for(const registration of this.registrations.reverse())await registration.dispose();}
}
