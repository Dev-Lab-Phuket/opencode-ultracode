import {Plugin} from '@opencode/plugin';
import type {Context} from '@opencode/plugin/promise/plugin';
import {homedir} from 'node:os';import {isAbsolute,join} from 'node:path';
import {constants} from 'node:fs';import {open} from 'node:fs/promises';
import {type Store,projectCapacity,HANDED_OVER} from './storage/store';import {ControlService} from './control/service';
import {launchPresentation} from './control/display';
import {installOwnershipBoundary} from './host/ownership';import {installDurableAdapter,proposeNativeRun} from './host/durable';import {nativeDelivery} from './host/delivery';import {RunSessions} from './host/run-session';import {installRelay} from './host/relay';import {invokingWorkspace} from './workspaces/invoking';import {dispatchControl,type ControlRequest} from './cli/commands';import {object,canonical,type JSONValue} from './contracts/json';import type {Rule} from './host/policy';
import {ClientAuthorization} from './control/authorization';
import {controlAdapter} from './control/native';
import {Transcripts} from './host/transcript';
import {terminalRunStates} from './control/run-states';
import {installLibrary,libraryAction} from './library/native';
import {runNative} from './host/run';
import {viewSnapshot} from './control/snapshot';
import {resolvePluginOptions} from './host/configuration';
import {actionRequest,assertActionFamily} from './control/actions';
import {actionErrors,actionFailure} from './control/action-rpc';
import {projectOwner,type ProjectOwner} from './host/project-owner';import {createLocationRequests,projectRoute} from './host/project-route';
import {registerWorkflowLimit} from './runtime/workflow-queue';
import {PLUGIN_VERSION,newerVersion} from './host/version';
import {assertLaunch} from './host/launch-permission';
import {installSkill} from './activation/skill';
import {installLeadDelegation,leadDelegationOption} from './host/lead-delegation';
import {checkHostCapabilities} from './host/compatibility';
import {projectHosts,type LiveHosts} from './host/live-hosts';
import {roadmapList,roadmapRequest,roadmapProperties} from './roadmap/control';
import {progressionProperties} from './roadmap/progression';
import {retentionRequest} from './control/retention';
import {completionResultChars,promptWarningChars} from './storage/completion';
import {PROBLEM_TOOL,problemInput,problemReportsOption,recordProblem} from './storage/problems';
const globals=globalThis as typeof globalThis&{[key:symbol]:unknown};
export const PLUGIN_ID='ultracode.server';
type LaunchTool=Parameters<typeof assertLaunch>[1];
function endpoint(service:ControlService){return {
 async run(ctx:Context,input:unknown,tool:LaunchTool){if(service.store.retired)throw Error(HANDED_OVER);await assertLaunch(ctx,tool,'ultracode_run');return {content:await runNative(ctx,service,tool.sessionID,object(input))};},
 action:(ctx:Context,input:unknown)=>actionRequest(ctx,service,input),
 snapshot(ctx:Context,input:unknown,inspectionSignal?:AbortSignal){const value=object(input);if(value.sessionID!==undefined&&typeof value.sessionID!=='string')throw Error('SESSION_ID_REQUIRED');if(value.scope!==undefined&&value.scope!=='session'&&value.scope!=='all')throw Error('SNAPSHOT_SCOPE');if(value.view!==undefined&&value.view!=='sidebar'&&value.view!=='full')throw Error('SNAPSHOT_VIEW');return viewSnapshot(ctx,service,{sessionID:value.sessionID as string|undefined,scope:value.scope as 'session'|'all'|undefined,view:value.view as 'sidebar'|'full'|undefined},inspectionSignal);},
 roadmaps:(ctx:Context,input:unknown)=>roadmapList(ctx,service,input,'sidebar'),
 roadmap:(ctx:Context,input:unknown)=>roadmapRequest(ctx,service,input,undefined,'sidebar'),
 library:(ctx:Context,origin:string,input:Record<string,unknown>)=>libraryAction(ctx,service.store,origin,input),
 problem:(sessionID:string,input:unknown)=>({content:recordProblem(service.store,sessionID,input)}),
 migrate:(ctx:Context,hosts:LiveHosts)=>service.migrateHost(ctx,workspace=>hosts.select(workspace)),
 async control(ctx:Context,input:unknown,tool:{sessionID:string}){
  const request=object(input) as unknown as ControlRequest;
  if(request.action==='retention')return {content:canonical(await retentionRequest(ctx,service,request.input??{},tool.sessionID))};
  if(request.action==='roadmap')return {content:canonical(await roadmapRequest(ctx,service,request.input??{},tool.sessionID))};
  if(request.action==='lint'){if(typeof request.input?.source!=='string')throw Error('SOURCE_REQUIRED');const {lintWorkflow}=await import('./library/lint');return {content:canonical(lintWorkflow(request.input.source))};}
  if(['list','explain','export'].includes(request.action))return {content:canonical(await libraryAction(ctx,service.store,tool.sessionID,object(input)))};
  if(request.action==='runs'){try{await assertActionFamily(ctx,service,tool.sessionID,tool.sessionID);}catch{throw Error('ORIGIN_CONTROL_DENIED');}return {content:canonical(await viewSnapshot(ctx,service,{scope:'all'}))};}
  if(!['status','inspect','pause','resume','stop','dismiss','undismiss'].includes(request.action))throw Error('UNKNOWN_CONTROL');
  request.id=await new ClientAuthorization(service,(caller,origin)=>assertActionFamily(ctx,service,caller,origin)).assertRun(tool.sessionID,request.id);
  if(request.action==='dismiss'||request.action==='undismiss')return {content:canonical(service[request.action](request.id))};
  if(request.action==='inspect'){const detail=await service.inspect(request.id,request.input?.source===true,request.input?.resultOffset===undefined?0:request.input.resultOffset as number);return {content:canonical({...detail,run:{...detail.run,...launchPresentation(service.store,service.resolve(request.id),detail.run.state)}})};}
  if(request.action==='status'){const status=service.status(request.id),rawState=status.state,launch=launchPresentation(service.store,service.resolve(request.id),rawState);return {content:'State: '+(launch.displayState==='incomplete'?'Launch incomplete':status.displayState??rawState)+(launch.displayReason?'; '+launch.displayReason:status.queueReason?'; '+status.queueReason:'')+'; '+status.callsCount+' agents. Run '+status.id};}return {content:canonical(await dispatchControl(service,request))};
 },
};}
type Endpoint=ReturnType<typeof endpoint>;
interface SharedService {service:ControlService;hosts:LiveHosts;runs:RunSessions;endpoint?:Endpoint;ready?:Promise<void>;close?():Promise<void>}
const servicesKey=Symbol.for('ultracode.workflow-services.v1');
globals[servicesKey]??=new Map();const owners=globals[servicesKey] as Map<string,SharedService>;
function generation(ownership:ProjectOwner,hosts:LiveHosts,ctx:Context):SharedService{
 const store=ownership.store,route=projectRoute<Endpoint>(store.root),previous=owners.get(store.root);
 if(previous?.service.store===store)return previous;
 const workspace=(id?:string)=>id?object(JSON.parse(store.get(id).snapshot)).workspace as string:undefined;
 // Same-attempt continuation can outlive an adapter, but not this service generation.
 const transcripts=new Transcripts();
 const service:ControlService=new ControlService(store,{
  async propose(controller,input,invoking){const r=object(input);if(typeof r.source!=='string'||typeof r.origin!=='string'||!Array.isArray(r.rules)||!r.models||typeof r.models!=='object')throw Error('PROPOSAL_INPUT');const proposal=await proposeNativeRun(hosts.select(undefined,invoking),controller,{limitWaits:r.limitWaits as number|undefined,limitHorizonMs:r.limitHorizonMs as number|undefined,stallMs:r.stallMs as number|undefined,budget:r.budget as number|undefined,workflows:r.workflows as {name:string;source:string}[]|undefined,argsPresent:r.argsPresent!==false,...(typeof r.resumeFromRunId==='string'?{resumeFromRunId:r.resumeFromRunId}:{}),...(typeof r.title==='string'?{title:r.title}:{}),...(typeof r.workspace==='string'?{workspace:r.workspace}:{}),inheritOriginPermissions:r.inheritOriginPermissions===true,source:r.source,args:(r.args??null) as JSONValue,origin:r.origin,rules:r.rules as Rule[],models:r.models as Record<string,string>,agents:r.agents as Record<string,string>|undefined,roles:r.roles as Record<string,{base:'reader'|'writer'}>|undefined,prompts:r.prompts as Record<string,string[]>|undefined});return {...proposal,baseline:proposal.baseline};},
  adapter:async(id,autoResume)=>{const host=hosts.select(workspace(id));const parent=await runs.prepare(id);return Object.assign(controlAdapter(host,await installDurableAdapter(host,store,id,autoResume,parent,parent?runs.placedDirectory(id):undefined,transcripts)),{host});},
  delivery:(_origin,id)=>runs.delivery(id!),settled:id=>{if(terminalRunStates.has(store.head(id).state))for(const call of store.calls(id))transcripts.forget(call.session_id);runs.settled(id);},hostFor:id=>hosts.select(workspace(id)),baseline:async workspace=>(await invokingWorkspace(workspace,workspace,undefined)).baseline,
 });
 const runs:RunSessions=new RunSessions(store,{host:id=>hosts.select(workspace(id)),title:id=>service.title(id)??'Workflow',active:id=>service.isActive(id),stop:id=>{service.stop(id);},legacy:id=>nativeDelivery(hosts.select(workspace(id)),String(store.head(id).origin),store)});
 const pin=ownership.retain();
 const dispatch=endpoint(service);
 const forget=()=>{route.clear(dispatch);if(owners.get(store.root)===shared)owners.delete(store.root);};
 const close=async()=>{forget();runs.closing();service.suspend();runs.abort();try{await service.close();}finally{transcripts.clear();runs.detach();}};
 const shared:SharedService={service,hosts,runs,endpoint:dispatch,close:()=>pin.disposeIfLast(close)};owners.set(store.root,shared);
 shared.ready=(async()=>{
  try{
   configureService(ctx,service);
   await installOwnershipBoundary(ctx,store);
   const handed=ownership.handedOver();if(handed)service.adoptHandedOver(handed.runs,handed.from,PLUGIN_VERSION);
   await service.reconnect({background:true,reconcileRoadmaps:true});service.regenerateDigests();
   service.startRetention();service.startCatalogMigration();
   ownership.retirement({prepare:()=>route.prepare(),active:()=>service.activeRuns(),retire:async()=>{
    forget();runs.closing();service.suspend();runs.abort();try{await service.retire();}finally{transcripts.clear();runs.detach();await pin.dispose(close);}
   }});
   route.publish(dispatch);
  }catch(error){try{await ownership.failInitialization(close);}finally{pin.release();}throw error;}
  finally{ownership.finishHandover();}
 })();
 return shared;
}
function loadGeneration(ownership:ProjectOwner,hosts:LiveHosts,ctx:Context):SharedService{
 try{return generation(ownership,hosts,ctx);}catch(error){
  void ownership.failInitialization(async()=>{try{ownership.store.release();}finally{ownership.store.close();}}).catch(()=>{});
  throw error;
 }
}
function configureService(ctx:Context,service:ControlService){
 const store=service.store;store.digests=ctx.options.digests!==false;store.roadmaps=ctx.options.roadmaps!==false;
 store.completionResultChars=completionResultChars(ctx.options.completionResultChars);store.promptWarningChars=promptWarningChars(ctx.options.promptWarningChars);
 service.configureRetention(ctx.options.retention);
}
interface Candidate {version:string;start():boolean}
const candidateKey=Symbol.for('ultracode.project-handover-candidates.v1');
globals[candidateKey]??=new Map();const candidates=globals[candidateKey] as Map<string,Set<Candidate>>;
function deferHandover(ctx:Context,ownership:ProjectOwner,hosts:LiveHosts){
 const root=ownership.store.root,route=projectRoute<Endpoint>(root);
 let set=candidates.get(root);if(!set){set=new Set();candidates.set(root,set);}const pending=set;
 let takingOver:Promise<void>|undefined;
 const candidate:Candidate={version:PLUGIN_VERSION,start(){
  const next=ownership.retryHandover();if(!next)return false;
  takingOver=next.then(async successor=>{
   try{await loadGeneration(successor,hosts,ctx).ready;}
   finally{successor.release();}
  }).catch(error=>{console.error('Ultracode deferred service handover failed:',String(error));});
  return true;
 }};
 pending.add(candidate);
 const cancel=route.whenIdle(()=>{
  let latest:Candidate|undefined;for(const item of pending)if(!latest||newerVersion(item.version,latest.version))latest=item;
  if(latest){pending.delete(latest);try{latest.start();}catch(error){console.error('Ultracode deferred service handover failed:',String(error));}}
  if(!pending.size&&candidates.get(root)===pending)candidates.delete(root);
 });
 return async()=>{cancel();pending.delete(candidate);if(!pending.size&&candidates.get(root)===pending)candidates.delete(root);await takingOver;};
}
// Context has no logger. Append only to an existing regular host log; never create one or follow its symlink.
export function viewRpcLogger(directory:string,fallback:(message:string)=>void=message=>console.warn(message)){
 const main=join(directory,'opencode.log'),local=join(directory,'opencode-local.log');
 return async (message:string)=>{try{
  const flags=constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW|constants.O_NONBLOCK;
  const fd=await open(main,flags).catch(error=>{if(error.code!=='ENOENT')throw error;return open(local,flags);});
  try{if(!(await fd.stat()).isFile())throw Error('HOST_LOG_UNAVAILABLE');await fd.writeFile('timestamp='+new Date().toISOString()+' level=WARN role=server service=ultracode message='+JSON.stringify(message)+'\n');}finally{await fd.close();}
 }catch{fallback(message);}};
}
export function viewRpcTiming(value:unknown,log:(message:string)=>void|Promise<void>=message=>console.warn(message)){
 const threshold=value===undefined?250:value;
 if(typeof threshold!=='number'||!Number.isSafeInteger(threshold)||threshold<0)throw Error('SLOW_VIEW_RPC_MS');
 return async <T>(name:string,run:()=>Promise<T>):Promise<T>=>{
  if(!threshold)return run();
  const start=performance.now();try{return await run();}finally{const ms=performance.now()-start;if(ms>=threshold)void Promise.resolve().then(()=>log('[ultracode] slow RPC '+name+' '+ms.toFixed(1)+' ms')).catch(()=>{});}
 };
}
export async function setupServer(ctx:Context){
 checkHostCapabilities(ctx);
 if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('PLATFORM_UNSUPPORTED');
 ctx=await resolvePluginOptions(ctx);
 const dataHome=process.env.XDG_DATA_HOME,timeViewRpc=viewRpcTiming(ctx.options.slowViewRpcMs,viewRpcLogger(join(dataHome&&isAbsolute(dataHome)?dataHome:join(homedir(),'.local','share'),'opencode','log')));
 if(ctx.options.sidebarLiveInspection!==undefined&&typeof ctx.options.sidebarLiveInspection!=='boolean')throw Error('SIDEBAR_LIVE_INSPECTION_BOOLEAN');
 const releaseWorkflowLimit=registerWorkflowLimit(ctx.options.maxConcurrentWorkflows);try{
 const relayRegistration=await installRelay(ctx);
 const stopRoleAgents=await (async()=>{try{return await (await import('./host/role-agents')).installRoleAgents(ctx);}catch(error){await relayRegistration.dispose();throw error;}})();
 const dataParent=typeof ctx.options.dataDirectory==='string'?ctx.options.dataDirectory:join(homedir(),'.local','share','opencode','ultracode');
 if(ctx.options.digests!==undefined&&typeof ctx.options.digests!=='boolean'){await stopRoleAgents();await relayRegistration.dispose();throw Error('DIGESTS_BOOLEAN');}
 const ownership=await projectOwner(ctx.location.directory,dataParent,projectCapacity(ctx.options.projectCapacityBytes),{handover:ctx.options.serviceHandover!==false,routed:true}).catch(async error=>{await stopRoleAgents();await relayRegistration.dispose();throw error;}),store=ownership.store;
 const hosts=projectHosts(store.root),route=projectRoute<Endpoint>(store.root);hosts.register(ctx);
 const regs:{dispose():Promise<void>}[]=[];
 let shared:SharedService|undefined,legacy:Endpoint|undefined;
 const location=createLocationRequests();
 let cancelHandover:(()=>Promise<void>)|undefined,disposed=false;
 // A takeover whose successor failed after retirement leaves no endpoint. A live location then opens the project
 // afresh (recovering its runs as after a restart) instead of refusing every request until a new setup.
 let recovering:Promise<void>|undefined;
 const recover=()=>{
  recovering??=(async()=>{
   const fresh=await projectOwner(ctx.location.directory,dataParent,projectCapacity(ctx.options.projectCapacityBytes),{handover:ctx.options.serviceHandover!==false,routed:true});
   try{await loadGeneration(fresh,hosts,ctx).ready;}finally{fresh.release();}
  })().finally(()=>{recovering=undefined;});
  return recovering;
 };
 const request=<T>(handler:(dispatch:Endpoint)=>T|Promise<T>):Promise<T>=>{
  const invoke=(dispatch:Endpoint)=>location.run(()=>handler(dispatch));
  if(legacy)return invoke(legacy);
  return route.run(invoke).catch(async(error:unknown)=>{
   if(disposed||!String(error).includes('ULTRACODE_SERVICE_UNAVAILABLE'))throw error;
   await recover();return route.run(invoke);
  });
 };
 const cleanup=async()=>{
  if(disposed)return;disposed=true;const drained=location.close();
  // Do not interpret host cancellation during eviction as an intent to stop a workflow.
  owners.get(store.root)?.runs.closing();
  try{
   await cancelHandover?.();await drained;
   owners.get(store.root)?.runs.closing();
   try{await stopRoleAgents();}finally{for(const registration of regs.reverse())await registration.dispose().catch(()=>{});}
  }finally{
   hosts.unregister(ctx);
   try{
    if(legacy&&shared){
     const old=shared;old.hosts.unregister(ctx);if(old.hosts.size)await legacy.migrate(ctx,old.hosts).catch(()=>{});
     await ownership.dispose(async()=>{old.runs.closing();old.service.suspend();old.runs.abort();try{await old.service.close();}finally{old.runs.detach();if(owners.get(store.root)===old)owners.delete(store.root);}});
    }else{
     if(hosts.size)await route.run(dispatch=>dispatch.migrate(ctx,hosts)).catch(()=>{});
     await ownership.dispose(async()=>{try{store.release();}finally{store.close();}});
     if(!hosts.size)await new Promise<void>((resolve,reject)=>{route.whenIdle(()=>{
      if(hosts.size){resolve();return;}
      const unlock=route.prepare()!;const current=owners.get(store.root);
      Promise.resolve().then(()=>current?.close?.()).then(resolve,reject).finally(unlock);
     });});
    }
   }finally{await relayRegistration.dispose();}
  }
 };
 try{
 shared=loadGeneration(ownership,hosts,ctx);legacy=shared.endpoint?undefined:endpoint(shared.service);if(legacy)shared.hosts.register(ctx);
 await shared.ready;await installOwnershipBoundary(ctx,store);
 if(!store.retired){configureService(ctx,shared.service);shared.service.resumeUnowned?.();shared.service.startRetention();}
 if(typeof ctx.skill?.transform==='function')regs.push(await installSkill(ctx));
 const lead=leadDelegationOption(ctx.options.leadDelegation);if(lead)regs.push(await installLeadDelegation(ctx,lead));
 const library=await installLibrary(ctx,(origin,input)=>request(dispatch=>dispatch.library(ctx,origin,input)));regs.push({dispose:()=>library.close()});
 regs.push(await ctx.rpc.register({id:'ultracode.actions.v1',methods:{request:{input:{type:'object',properties:{sessionID:{type:'string'},action:{type:'string',enum:['pause','resume','stop','retry','dismiss','undismiss']},id:{type:'string'}},required:['sessionID','action','id'],additionalProperties:false},output:{type:'object',properties:{text:{type:'string'}},required:['text']},errors:actionErrors}},events:{}},{request:async(input,c)=>{try{return await request(dispatch=>dispatch.action(ctx,input));}catch(error){const failure=actionFailure(error);return c.error('action.rejected',failure.message,{code:failure.code});}}}));
 regs.push(await ctx.tool.transform(editor=>editor.add({name:'ultracode_run',description:'Run source, scriptPath or a saved workflow in the background. Explicit roadmap bindings require verified transitive dependencies. roadmapIntent verification or repair targets only the bound unresolved milestone, not downstream implementation. A roadmapPlan may persist progression with verifyExistingFirst and repairTargets. Retries preserve binding and intent; finish with top-level roadmapVerification covering acceptance. Optional workspace selects a subdirectory or linked Git worktree.',input:{type:'object',properties:{budget:{type:'integer',minimum:1},workflow:{type:'string'},source:{type:'string'},scriptPath:{type:'string'},resumeFromRunId:{type:'string'},title:{type:'string'},workspace:{type:'string'},roadmapId:{type:'string'},milestoneId:{type:'string'},roadmapIntent:{type:'string',enum:['implementation','verification','repair']},roadmapPlan:{type:'object',properties:{title:{type:'string',maxLength:240},specRef:{type:'string',maxLength:4096},reason:{type:'string',maxLength:4096},progression:progressionProperties,milestones:{type:'array',maxItems:100,items:{type:'object',properties:{id:{type:'string'},title:{type:'string'},goal:{type:'string'},acceptance:{type:'array',items:{type:'string'}},dependsOn:{type:'array',items:{type:'string'}}},required:['id','title','goal','acceptance','dependsOn'],additionalProperties:false}}},required:['title','milestones'],additionalProperties:false},args:{}},additionalProperties:false},options:{codemode:false},execute:(input,tool)=>request(dispatch=>dispatch.run(ctx,input,tool))})));
 const inspectionAbort=new AbortController();regs.push({dispose:async()=>{inspectionAbort.abort();}});
 regs.push(await ctx.rpc.register({id:'ultracode.view.v1',methods:{snapshot:{input:{type:'object',properties:{sessionID:{type:'string'},scope:{type:'string',enum:['session','all']},view:{type:'string',enum:['sidebar','full']}},additionalProperties:false},output:{type:'object'}}},events:{}},{snapshot:input=>timeViewRpc('ultracode.view.v1/snapshot',()=>request(dispatch=>dispatch.snapshot(ctx,input,inspectionAbort.signal)))}));
 regs.push(await ctx.rpc.register({id:'ultracode.roadmaps',methods:{list:{input:{type:'object',properties:{sessionId:{type:'string'}},additionalProperties:false},output:{type:'object'},errors:actionErrors}},events:{}},{list:async(input,c)=>{
   try{return await timeViewRpc('ultracode.roadmaps/list',()=>request(dispatch=>dispatch.roadmaps(ctx,input)));}
   catch(error){
    const failure=actionFailure(error);if(failure.code!=='ACTION_OWNED_CHILD_DENIED')throw error;
    return c.error('action.rejected',failure.message,{code:failure.code});
   }
  }}));
 regs.push(await ctx.rpc.register({id:'ultracode.roadmap',methods:{request:{input:{type:'object',properties:roadmapProperties,required:['sessionId','operation'],additionalProperties:false},output:{type:'object'}}},events:{}},{request:input=>request(dispatch=>dispatch.roadmap(ctx,input))}));
 regs.push(await ctx.tool.transform(editor=>editor.add({name:'ultracode_control',description:'Inspect/control workflows and catalogs. inspect returns the full run result in 16384-character pages: pass input.resultOffset (result.nextOffset) for the next page. Retention: action retention with input {operation:report|apply|compact,confirm?,familyIds?}. Report is read-only; apply archives and reclaims obsolete private artifacts/scripts; compact is explicit idle-only SQLite reclamation. Mutations require confirm:true and native maintenance permission from the same-project root session. Dismiss terminal workflows without deleting history; undismiss restores visibility by run ID. Roadmaps: action roadmap with input {operation:list|get|history|create|select|update|milestone-update|link-run,roadmapId?,milestoneId?,expectedRevision?,reason?,title?,specRef?,milestones?,patch?,runId?,before?,limit?}. get returns milestone summaries; get with milestoneId returns paged full evidence (exclusive before index, limit 1..100, default 20). Writes return compact acknowledgements. history is read-only, paginated by exclusive before revision with limit 1..200 (default 50). Updates require expectedRevision and reason. link-run attaches an existing unbound workflow and observes its outcome. Verification evidence may retire obsolete checks with retires:[{command,reason}].',input:{type:'object',properties:{name:{type:'string'},overwrite:{type:'boolean'},action:{type:'string',enum:['runs','status','inspect','pause','resume','stop','dismiss','undismiss','list','explain','export','lint','roadmap','retention']},id:{type:'string'},input:{type:'object',additionalProperties:true}},required:['action'],additionalProperties:false},options:{codemode:false},execute:(input,tool)=>request(dispatch=>dispatch.control(ctx,input,tool))})));
 // Unattended agents cannot ask questions; this narrow tool records task/environment problems for the lead.
 // Only owned workflow agent sessions may call it (recordProblem rejects every other session).
 // Each handle is tracked as soon as it registers, so a later registration failure still disposes it.
 if(problemReportsOption(ctx.options.problemReports)){regs.push(await ctx.session.hook('context',async event=>{if(!(PROBLEM_TOOL in event.tools))return;let owned=true;try{owned=!!store.db.query('SELECT 1 FROM owned_sessions WHERE session_id=?').get(event.sessionID);}catch{/* The tool itself still rejects unowned callers. */}if(!owned)delete event.tools[PROBLEM_TOOL];}));regs.push(await ctx.tool.transform(editor=>editor.add({name:PROBLEM_TOOL,description:'Workflow agents only: report a problem with your task or environment that you cannot fix yourself, such as a missing file or command, a credential that does not work, a tool that fails without an error, or instructions that contradict the code. The lead sees every report when the workflow completes. Not for task results or progress.',input:problemInput,options:{codemode:false},execute:(input,tool)=>request(dispatch=>{if(!dispatch.problem)throw Error('PROBLEM_REPORT_UNAVAILABLE');return dispatch.problem(tool.sessionID,input);})})));}
 if(ownership.handoverDeferred)cancelHandover=deferHandover(ctx,ownership,hosts);
 return async()=>{try{await cleanup();}finally{releaseWorkflowLimit();}};
 }catch(error){await cleanup();throw error;}
 }catch(error){releaseWorkflowLimit();throw error;}
}
export default Plugin.define({id:PLUGIN_ID,setup:setupServer});
