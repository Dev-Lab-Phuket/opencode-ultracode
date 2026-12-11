import {randomUUID} from 'node:crypto';
import {canonical,object} from '../contracts/json';
import type {Store} from '../storage/store';
import type {Evidence,EvidenceKind,Milestone,MilestoneStatus,Roadmap,RoadmapBinding,RoadmapList} from './types';
import {terminalRunStates} from '../control/run-states';
import {currentFailures,unresolvedFailure} from './evidence';
import {roadmapScopeKey,withScopeKeys} from './completion';
import {assertProgression,progression,withReadiness} from './progression';
import type {RoadmapIntent} from './types';
import {migrateRoadmapHistory} from './history';
import type {RoadmapHistory} from './types';
import {clipSummary} from './views';
import {normalizeAcceptance,normalizeChecks,failedChecksCause} from './envelope';
const statuses:MilestoneStatus[]=['planned','in_progress','implemented','verified','unstable','blocked'];
const kinds:EvidenceKind[]=['note','implementation','verification_passed','verification_failed','run_succeeded','run_failed','run_stopped'];
const text=(value:unknown,max=4096,name?:string)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('ROADMAP_TEXT'+(name?': '+name+' must be a non-empty string'+(max<1e6?' of at most '+max+' characters':'')+'; got '+(typeof value==='string'?(value.trim()?value.length+' characters':'blank'):value===null?'null':Array.isArray(value)?'array':typeof value):''));return value.trim();};
const id=(value:unknown)=>{const result=text(value,160);if(!/^[a-zA-Z0-9_.:-]+$/.test(result))throw Error('ROADMAP_ID');return result;};
function keys(value:Record<string,unknown>,allowed:string[]){const unknown=Object.keys(value).filter(k=>!allowed.includes(k));if(unknown.length)throw Error('ROADMAP_FIELD: unknown field '+unknown.join(', ')+'; allowed: '+allowed.join(', '));}
function strings(value:unknown,max=100,name?:string){if(!Array.isArray(value)||value.length>max)throw Error('ROADMAP_ARRAY'+(name?': '+name+' must be an array of at most '+max+' strings':''));return value.map((v,i)=>text(v,4096,name&&name+'['+i+']'));}
function plan(value:unknown,prior?:Milestone):Milestone {const v=object(value);keys(v,['id','title','goal','acceptance','dependsOn']);const result:Milestone={...(prior??{status:'planned',evidence:[],runIds:[]}),id:id(v.id),title:text(v.title,240),goal:text(v.goal),acceptance:strings(v.acceptance),dependsOn:strings(v.dependsOn).map(id)};if(prior&&canonical({title:prior.title,goal:prior.goal,acceptance:prior.acceptance,dependsOn:prior.dependsOn})!==canonical({title:result.title,goal:result.goal,acceptance:result.acceptance,dependsOn:result.dependsOn})&&result.status==='verified')result.status='implemented';return result;}
function graph(milestones:Milestone[]){if(!milestones.length||milestones.length>100)throw Error('ROADMAP_MILESTONES_LIMIT');const map=new Map(milestones.map(m=>[m.id,m]));if(map.size!==milestones.length)throw Error('ROADMAP_DUPLICATE_MILESTONE');const seen=new Set<string>(),active=new Set<string>();const visit=(key:string)=>{if(active.has(key))throw Error('ROADMAP_DEPENDENCY_CYCLE');if(seen.has(key))return;const m=map.get(key);if(!m)throw Error('ROADMAP_DEPENDENCY_MISSING');active.add(key);for(const dep of m.dependsOn)visit(dep);active.delete(key);seen.add(key);};for(const m of milestones)visit(m.id);}
function evidence(value:unknown):Evidence {
 const v={...object(value)};keys(v,['kind','summary','runId','branch','commit','acceptance','checks','retires']);
 if(v.acceptance!==undefined)v.acceptance=normalizeAcceptance(v.acceptance,'evidence.acceptance',v.kind!=='verification_passed');if(v.checks!==undefined)v.checks=normalizeChecks(v.checks,'evidence.checks');if(!kinds.includes(v.kind as EvidenceKind))throw Error('ROADMAP_EVIDENCE_KIND: evidence.kind must be one of '+kinds.join(', ')+'; got '+JSON.stringify(v.kind??null)+'. Record a passed verification as kind verification_passed with acceptance and checks [{command,exitCode}]');
 if(typeof v.summary==='string'&&v.summary.length>1024)throw Error('ROADMAP_EVIDENCE_SUMMARY_LIMIT: keep summaries under 1024 characters; reference run IDs, commits or files instead of pasting logs');
 const result:Evidence={kind:v.kind as EvidenceKind,summary:text(v.summary),at:Date.now(),...(v.runId!==undefined?{runId:id(v.runId)}:{}),...(v.branch!==undefined?{branch:text(v.branch,240)}:{}),...(v.commit!==undefined?{commit:text(v.commit,160)}:{})};
 if(v.acceptance!==undefined)result.acceptance=strings(v.acceptance,100,'evidence.acceptance');
 if(v.checks!==undefined){if(!Array.isArray(v.checks)||v.checks.length>100)throw Error('ROADMAP_CHECKS_LIMIT');result.checks=v.checks.map(value=>{const check=object(value);keys(check,['command','exitCode']);if(!Number.isSafeInteger(check.exitCode))throw Error('ROADMAP_CHECK_EXIT_CODE');return {command:text(check.command),exitCode:check.exitCode as number};});}
 if(v.retires!==undefined){if(result.kind!=='verification_passed')throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');if(!Array.isArray(v.retires)||v.retires.length>100)throw Error('ROADMAP_RETIREMENTS_LIMIT');result.retires=v.retires.map(value=>{const retirement=object(value);keys(retirement,['command','reason']);text(retirement.command,4096);text(retirement.reason,1024);return {command:retirement.command as string,reason:retirement.reason as string};});}
 if(result.kind==='verification_passed'&&(!result.acceptance?.length||!result.checks?.length||result.checks.some(c=>c.exitCode!==0)))throw Error('ROADMAP_VERIFICATION_EVIDENCE_REQUIRED');
 if(result.checks?.some(c=>c.exitCode!==0)&&!['verification_failed','run_failed','run_stopped'].includes(result.kind))throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');
 return result;
}
function milestoneDelta(before:Milestone|undefined,after:Milestone){if(!before)return after;const fields:Record<string,unknown>={id:after.id};for(const key of ['title','goal','acceptance','dependsOn','status','phase','branch','commit'] as const)if(canonical(before[key]??null)!==canonical(after[key]??null))fields[key]=after[key]??null;if(after.evidence.length>before.evidence.length)fields.evidenceRefs=after.evidence.slice(before.evidence.length).map((_,i)=>before.evidence.length+i);if(after.runIds.length>before.runIds.length)fields.runIdsAdded=after.runIds.slice(before.runIds.length);return fields;}
export class RoadmapStore {
 constructor(readonly store:Store,readonly enabled=store.roadmaps){}
 private assert(){if(!this.enabled)throw Error('ROADMAPS_DISABLED');this.store.assertOwner();}
 private present(payload:string):Roadmap {const roadmap=withReadiness(withScopeKeys(JSON.parse(payload)));const history=this.history(roadmap.id,undefined,20);return {...roadmap,history:history.entries,historyTotal:history.total,storage:{bytes:Buffer.byteLength(payload),limit:Math.min(1048576,this.store.limits.journal)}};}
 list(sessionId?:string):RoadmapList {if(!this.enabled)return {roadmaps:[],enabled:false};this.assert();if(sessionId!==undefined)id(sessionId);const selection=sessionId?this.store.db.query('SELECT roadmap_id FROM roadmap_selections WHERE session_id=?').get(sessionId) as {roadmap_id:string}|null:null;return {roadmaps:(this.store.db.query('SELECT payload FROM roadmaps ORDER BY rowid DESC').all() as {payload:string}[]).map(r=>this.present(r.payload)),...(selection?{selectedRoadmapId:selection.roadmap_id}:{}),enabled:true};}
 get(roadmapId:unknown):Roadmap {this.assert();const row=this.store.db.query('SELECT payload FROM roadmaps WHERE id=?').get(id(roadmapId)) as {payload:string}|null;if(!row)throw Error('ROADMAP_NOT_FOUND');return this.present(row.payload);}
 history(roadmapId:unknown,before?:unknown,limit:unknown=50):{roadmapId:string;entries:RoadmapHistory[];total:number;nextBefore?:number}{
  this.assert();const key=id(roadmapId);if(!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>200)throw Error('ROADMAP_HISTORY_LIMIT');if(before!==undefined&&(!Number.isSafeInteger(before)||Number(before)<1))throw Error('ROADMAP_HISTORY_BEFORE');
  if(!this.store.db.query('SELECT 1 FROM roadmaps WHERE id=?').get(key))throw Error('ROADMAP_NOT_FOUND');
  const total=(this.store.db.query('SELECT COUNT(*) AS n FROM roadmap_history WHERE roadmap_id=?').get(key) as {n:number}).n;
  const rows=this.store.db.query('SELECT revision,reason,change,at FROM roadmap_history WHERE roadmap_id=? AND (? IS NULL OR revision<?) ORDER BY revision DESC LIMIT ?').all(key,before===undefined?null:Number(before),before===undefined?null:Number(before),Number(limit)+1) as RoadmapHistory[];
  const more=rows.length>Number(limit);if(more)rows.pop();const entries=rows.reverse();return {roadmapId:key,entries,total,...(more?{nextBefore:entries[0]!.revision}:{})};
 }
 private save(roadmap:Roadmap){
  migrateRoadmapHistory(this.store.db,roadmap.id);
  withScopeKeys(roadmap);graph(roadmap.milestones);roadmap.progression=progression(roadmap.progression,roadmap.milestones);for(const m of roadmap.milestones)delete m.readiness;if(roadmap.milestones.some(m=>m.evidence.length>500||m.runIds.length>500))throw Error('ROADMAP_HISTORY_LIMIT');
  const entries=roadmap.history.filter(entry=>entry.revision===roadmap.revision);roadmap.history=[];delete roadmap.historyTotal;delete roadmap.storage;
  const payload=canonical(roadmap),bytes=Buffer.byteLength(payload);if(bytes>Math.min(1048576,this.store.limits.journal))throw Error('ROADMAP_PAYLOAD_LIMIT');const used=(this.store.db.query('SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS n FROM roadmaps WHERE id!=?').get(roadmap.id) as {n:number}).n;if(used+bytes>Math.min(4*1048576,this.store.limits.journal))throw Error('ROADMAP_PROJECT_LIMIT');
  this.store.db.query('INSERT INTO roadmaps VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload').run(roadmap.id,roadmap.revision,payload);
  for(const entry of entries)this.store.db.query('INSERT INTO roadmap_history VALUES(?,?,?,?,?)').run(roadmap.id,entry.revision,entry.reason,entry.change,entry.at);
 }
 validatePlan(value:unknown,origin:unknown,milestoneId:unknown,intent?:unknown){const v=object(value);keys(v,['title','specRef','milestones','reason','progression']);if(!Array.isArray(v.milestones))throw Error('ROADMAP_MILESTONES_REQUIRED');const milestones=v.milestones.map(m=>plan(m));graph(milestones);if(!milestones.some(m=>m.id===id(milestoneId)))throw Error('ROADMAP_MILESTONE_NOT_FOUND');const policy=progression(v.progression,milestones);assertProgression({id:'launch',milestones,progression:policy} as Roadmap,{roadmapId:'launch',milestoneId:id(milestoneId),intent:intent as RoadmapIntent});return {title:text(v.title,240),specRef:text(v.specRef===undefined?'session:'+id(origin):v.specRef),reason:text(v.reason===undefined?'Plan supplied at workflow launch':v.reason),progression:policy,milestones:milestones.map(({id,title,goal,acceptance,dependsOn})=>({id,title,goal,acceptance,dependsOn}))};}
 create(input:Record<string,unknown>):Roadmap {this.assert();if(Object.hasOwn(input,'automaticRunId'))throw Error('ROADMAP_FIELD');const now=Date.now();if(!Array.isArray(input.milestones))throw Error('ROADMAP_MILESTONES_REQUIRED');const milestones=input.milestones.map(m=>plan(m));const roadmap:Roadmap={id:input.roadmapId===undefined?randomUUID():id(input.roadmapId),title:text(input.title,240),specRef:text(input.specRef),revision:1,createdAt:now,updatedAt:now,milestones,progression:progression(input.progression,milestones),history:[]};roadmap.history.push({revision:1,reason:text(input.reason),change:canonical({operation:'create',title:roadmap.title,specRef:roadmap.specRef,milestones:roadmap.milestones,progression:roadmap.progression}),at:now});return this.store.transaction(()=>{if(this.store.db.query('SELECT 1 FROM roadmaps WHERE id=?').get(roadmap.id))throw Error('ROADMAP_EXISTS');if((this.store.db.query('SELECT COUNT(*) AS n FROM roadmaps').get() as {n:number}).n>=50)throw Error('ROADMAP_COUNT_LIMIT');this.save(roadmap);return this.get(roadmap.id);});}
 select(sessionId:unknown,roadmapId:unknown){this.assert();const session=id(sessionId),roadmap=this.get(roadmapId);this.store.transaction(()=>{if(!this.store.db.query('SELECT 1 FROM roadmap_selections WHERE session_id=?').get(session)&&(this.store.db.query('SELECT COUNT(*) AS n FROM roadmap_selections').get() as {n:number}).n>=10000)throw Error('ROADMAP_SELECTION_LIMIT');this.store.db.query('INSERT INTO roadmap_selections VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET roadmap_id=excluded.roadmap_id').run(session,roadmap.id);});return this.list(session);}
 private edit(roadmapId:unknown,revision:unknown,reason:unknown,change:string,fn:(r:Roadmap)=>void){
  this.assert();if(!Number.isSafeInteger(revision)||Number(revision)<1)throw Error('ROADMAP_REVISION_REQUIRED');const why=text(reason);
  return this.store.transaction(()=>{
   const roadmap=this.get(roadmapId);if(roadmap.revision!==revision)throw Error('ROADMAP_REVISION_CONFLICT');const before=structuredClone(roadmap);fn(roadmap);roadmap.revision++;roadmap.updatedAt=Date.now();
   const changed=roadmap.milestones.map(m=>milestoneDelta(before.milestones.find(old=>old.id===m.id),m)).filter(m=>Object.keys(m).length>1);
   const delta={operation:change,...(before.title!==roadmap.title?{title:roadmap.title}:{}),...(before.specRef!==roadmap.specRef?{specRef:roadmap.specRef}:{}),...(canonical(before.progression??null)!==canonical(roadmap.progression??null)?{progression:roadmap.progression}:{}),milestones:changed,removed:before.milestones.filter(m=>!roadmap.milestones.some(n=>n.id===m.id)).map(m=>m.id)};
   roadmap.history.push({revision:roadmap.revision,reason:why,change:canonical(delta),at:roadmap.updatedAt});this.save(roadmap);return this.get(roadmap.id);
  });
 }
 update(input:Record<string,unknown>){return this.edit(input.roadmapId,input.expectedRevision,input.reason,'update',r=>{
  const patch=object(input.patch);keys(patch,['title','specRef','milestones','progression']);const priorSpec=r.specRef,priorPolicy=progression(r.progression,r.milestones),pending=priorPolicy.verifyExistingFirst.filter(id=>r.milestones.find(m=>m.id===id)?.status!=='verified');
  if(patch.title!==undefined)r.title=text(patch.title,240);if(patch.specRef!==undefined)r.specRef=text(patch.specRef);
  if(patch.milestones!==undefined){if(!Array.isArray(patch.milestones))throw Error('ROADMAP_MILESTONES_REQUIRED');const next=patch.milestones.map(v=>plan(v,r.milestones.find(m=>m.id===object(v).id)));if(r.milestones.some(m=>!next.some(n=>n.id===m.id)&&(m.status!=='planned'||m.evidence.length||m.runIds.length)))throw Error('ROADMAP_PROGRESS_REMOVAL');r.milestones=next;}
  if(priorSpec!==r.specRef)for(const milestone of r.milestones)if(milestone.status==='verified')milestone.status='implemented';
  r.progression=progression(patch.progression??priorPolicy,r.milestones);if(priorPolicy.verifyExistingFirst.some(id=>(pending.includes(id)||r.milestones.find(m=>m.id===id)?.status!=='verified')&&!r.progression!.verifyExistingFirst.includes(id)))throw Error('ROADMAP_VERIFY_FIRST_REMOVAL');
 });}
 milestoneUpdate(input:Record<string,unknown>){
  return this.edit(input.roadmapId,input.expectedRevision,input.reason,'milestone-update:'+id(input.milestoneId),r=>{
   const m=this.milestone(r,input.milestoneId),patch=object(input.patch);
   const priorEvidenceCount=m.evidence.length;
   keys(patch,['status','phase','branch','commit','evidence']);
   if(patch.evidence!==undefined){
    if(!Array.isArray(patch.evidence)||patch.evidence.length>50)throw Error('ROADMAP_EVIDENCE_LIMIT: patch.evidence must be an array of at most 50 evidence objects {kind,summary,runId?,branch?,commit?,acceptance?,checks?,retires?}; got '+(Array.isArray(patch.evidence)?patch.evidence.length+' items':patch.evidence===null?'null':typeof patch.evidence));
    const added=patch.evidence.map(evidence);m.evidence.push(...added);
    if(added.some(e=>['verification_failed','run_failed','run_stopped'].includes(e.kind))&&added.some(e=>e.kind==='verification_passed'))throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');
    if(added.some(e=>['verification_failed','run_failed','run_stopped'].includes(e.kind)))m.status='unstable';
   }
   for(const key of ['phase','branch','commit'] as const)if(patch[key]!==undefined){const value=text(patch[key],240);if(key!=='phase'&&m[key]!==value&&m.status==='verified')m.status='implemented';m[key]=value;}
   if(patch.status!==undefined){if(!statuses.includes(patch.status as MilestoneStatus))throw Error('ROADMAP_STATUS');m.status=patch.status as MilestoneStatus;}
   if(patch.status==='verified'){const fresh=m.evidence.slice(priorEvidenceCount).filter(e=>e.kind==='verification_passed');if(!fresh.length)throw Error('ROADMAP_VERIFICATION_EVIDENCE_REQUIRED');const coverage=new Set(fresh.flatMap(e=>e.acceptance??[]));if(!m.acceptance.length||m.acceptance.some(a=>!coverage.has(a))||[...coverage].some(a=>!m.acceptance.includes(a)))throw Error('ROADMAP_ACCEPTANCE_COVERAGE_REQUIRED');}
   if(patch.status==='verified'){const failures=currentFailures(m);if(failures.length)throw Error('ROADMAP_OUTSTANDING_FAILURES: '+failures.flatMap(e=>e.checks?.map(c=>c.command)??[e.kind]).join('; ').slice(0,2048));}
   if(patch.status==='verified'){const resolved=m.evidence.slice(priorEvidenceCount).filter(e=>e.kind==='verification_passed').at(-1)!;resolved.verifiedRevision=r.revision+1;}
   const lastCheck=currentFailures(m).at(-1)??m.evidence.filter(e=>e.kind==='verification_passed').at(-1);
   if(['implemented','verified'].includes(m.status)&&lastCheck&&lastCheck.kind!=='verification_passed')throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');
   if(m.status==='verified'&&lastCheck?.kind!=='verification_passed')throw Error('ROADMAP_VERIFICATION_EVIDENCE_REQUIRED');
   if(m.status==='verified'&&m.runIds.length){
    const active=m.runIds.some(runId=>{const latest=this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_revisions'").get()?this.store.db.query('SELECT r.state FROM proposal_revisions p JOIN runs r ON r.id=p.proposal_id WHERE p.run_id=? ORDER BY p.revision DESC LIMIT 1').get(runId) as {state:string}|null:null;return latest&&!terminalRunStates.has(latest.state);});
    const observation=this.store.db.query('SELECT state FROM roadmap_run_observations WHERE run_id IN ('+m.runIds.map(()=>'?').join(',')+') ORDER BY rowid DESC LIMIT 1').get(...m.runIds) as {state:string}|null;
    if(active||observation?.state!=='succeeded')throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');
   }
   if(m.status==='implemented'&&unresolvedFailure(m))throw Error('ROADMAP_CONTRADICTORY_EVIDENCE');
  });
 }
 private milestone(r:Roadmap,milestoneId:unknown){const m=r.milestones.find(m=>m.id===id(milestoneId));if(!m)throw Error('ROADMAP_MILESTONE_NOT_FOUND');return m;}
 /** Automatic completion uses milestoneUpdate's exact manual verification gate. */
 complete(runId:string,attemptId:string,value:unknown,source:{branch:string;commit:string}){
  const binding=this.binding(runId);if(!binding)throw Error('ROADMAP_BINDING_REQUIRED');const r=this.get(binding.roadmapId),m=this.milestone(r,binding.milestoneId),v={...object(value)};
  const latest=this.store.db.query('SELECT r.id,r.state FROM runs r JOIN proposal_revisions p ON p.proposal_id=r.id JOIN roadmap_runs b ON b.run_id=p.run_id WHERE b.roadmap_id=? AND b.milestone_id=? ORDER BY r.rowid DESC LIMIT 1').get(binding.roadmapId,binding.milestoneId) as {id:string;state:string}|null;
  if(!latest||latest.id!==attemptId||latest.state!=='succeeded')throw Error('ROADMAP_COMPLETION_ATTEMPT_STALE');
  keys(v,['roadmapId','milestoneId','scopeKey','branch','commit','summary','acceptance','checks','retires']);
  v.acceptance=normalizeAcceptance(v.acceptance,'roadmapVerification.acceptance',false);v.checks=normalizeChecks(v.checks,'roadmapVerification.checks');
  const summary=clipSummary(text(v.summary,Number.MAX_SAFE_INTEGER,'roadmapVerification.summary'),1024);strings(v.acceptance,100,'roadmapVerification.acceptance');if(!Array.isArray(v.checks))throw Error('ROADMAP_VERIFICATION_EVIDENCE_REQUIRED: roadmapVerification.checks must be an array of {command,exitCode}');
  if((v.roadmapId!==undefined&&v.roadmapId!==binding.roadmapId)||(v.milestoneId!==undefined&&v.milestoneId!==binding.milestoneId))throw Error('ROADMAP_COMPLETION_BINDING_MISMATCH');
  const bound=this.store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RoadmapBound' ORDER BY seq DESC LIMIT 1").get(attemptId) as {payload:string}|null;
  const scopeKey=roadmapScopeKey(r,m);if((bound?JSON.parse(bound.payload).scopeKey!==scopeKey:v.scopeKey!==scopeKey)||(v.scopeKey!==undefined&&v.scopeKey!==scopeKey))throw Error('ROADMAP_COMPLETION_SCOPE_STALE');
  if((v.branch!==undefined&&v.branch!==source.branch)||(v.commit!==undefined&&v.commit!==source.commit))throw Error('ROADMAP_COMPLETION_SOURCE_STALE');
  const failed=Array.isArray(v.checks)&&v.checks.some(c=>object(c).exitCode!==0);
  const result=this.milestoneUpdate({roadmapId:r.id,milestoneId:m.id,expectedRevision:r.revision,reason:'Validated structured workflow completion',patch:{status:failed?'unstable':'verified',branch:source.branch,commit:source.commit,evidence:[{kind:failed?'verification_failed':'verification_passed',runId,summary,branch:source.branch,commit:source.commit,acceptance:v.acceptance,checks:v.checks,...(!failed&&v.retires!==undefined?{retires:v.retires}:{})}]}});
  if(failed)this.store.event(attemptId,'RoadmapCompletionRejected',{reason:'ROADMAP_COMPLETION_FAILED_CHECKS',message:failedChecksCause(v.checks)??'ROADMAP_COMPLETION_FAILED_CHECKS'});
  return result;
 }
 validateBinding(value:Record<string,unknown>,historical=false):RoadmapBinding|undefined {if(value.roadmapId===undefined&&value.milestoneId===undefined){if(value.roadmapIntent!==undefined)throw Error('ROADMAP_BINDING_REQUIRED');return;}this.assert();const binding:RoadmapBinding={roadmapId:id(value.roadmapId),milestoneId:id(value.milestoneId),...(value.roadmapIntent!==undefined?{intent:value.roadmapIntent as RoadmapIntent}:{})};const r=this.get(binding.roadmapId);this.milestone(r,binding.milestoneId);if(!historical)assertProgression(r,binding);return binding;}
 binding(runId:string):RoadmapBinding|undefined {const revisions=this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_revisions'").get();const alias=revisions?this.store.db.query('SELECT run_id FROM proposal_revisions WHERE proposal_id=?').get(runId) as {run_id:string}|null:null;const stable=alias?.run_id??runId;const row=this.store.db.query('SELECT roadmap_id,milestone_id FROM roadmap_runs WHERE run_id=?').get(stable) as {roadmap_id:string;milestone_id:string}|null;if(!row)return;const event=revisions?this.store.db.query("SELECT e.payload FROM run_events e JOIN proposal_revisions p ON p.proposal_id=e.run_id WHERE p.run_id=? AND e.type='RoadmapBound' ORDER BY p.revision DESC,e.seq DESC LIMIT 1").get(stable) as {payload:string}|null:null;const intent=event?JSON.parse(event.payload).intent:undefined;return {roadmapId:row.roadmap_id,milestoneId:row.milestone_id,...(intent&&intent!=='implementation'?{intent}:{})};}
 link(input:Record<string,unknown>,runId:string){const binding=this.validateBinding(input,true);if(!binding)throw Error('ROADMAP_BINDING_REQUIRED');return this.edit(binding.roadmapId,input.expectedRevision,input.reason,'link-run:'+id(runId),r=>{this.attach(r,binding.milestoneId,runId);});}
 private attach(r:Roadmap,milestoneId:string,runId:string){const old=this.binding(runId);if(old&&(old.roadmapId!==r.id||old.milestoneId!==milestoneId))throw Error('ROADMAP_RUN_ALREADY_BOUND');this.store.db.query('INSERT OR IGNORE INTO roadmap_runs VALUES(?,?,?)').run(runId,r.id,milestoneId);const m=this.milestone(r,milestoneId);if(!m.runIds.includes(runId)){m.runIds.push(runId);m.status=unresolvedFailure(m)?'unstable':'in_progress';}}
 /** Called inside revision binding transaction, before execution admission. */
 bindRun(binding:RoadmapBinding,runId:string){this.assert();return this.store.transaction(()=>{const r=this.get(binding.roadmapId);assertProgression(r,binding);this.attach(r,binding.milestoneId,runId);const m=this.milestone(r,binding.milestoneId);m.status=unresolvedFailure(m)?'unstable':'in_progress';r.revision++;r.updatedAt=Date.now();r.history.push({revision:r.revision,reason:'Workflow linked for progress reporting',change:canonical({operation:'link-run',runId,milestoneId:binding.milestoneId,intent:binding.intent??'implementation',status:m.status}),at:r.updatedAt});this.save(r);return this.get(r.id);});}
 /** Idempotent per physical attempt; success is implementation, never verification. */
 observe(runId:string,attemptId:string,state:string){
  if(!this.enabled||!['succeeded','failed','stopped','needs_attention'].includes(state))return;
  // Already recorded: skip the write transaction (startup checks every bound run, and nearly all are recorded).
  if((this.store.db.query('SELECT state FROM roadmap_run_observations WHERE attempt_id=?').get(attemptId) as {state:string}|null)?.state===state)return;
  const binding=this.binding(runId);if(!binding)return;
  this.store.transaction(()=>{
   const prior=this.store.db.query('SELECT state FROM roadmap_run_observations WHERE attempt_id=?').get(attemptId) as {state:string}|null;
   if(prior?.state===state)return;
   const r=this.get(binding.roadmapId),m=this.milestone(r,binding.milestoneId);
   this.store.db.query('DELETE FROM roadmap_run_observations WHERE attempt_id=?').run(attemptId);this.store.db.query('INSERT INTO roadmap_run_observations VALUES(?,?,?)').run(attemptId,runId,state);
   const outcome:Evidence={kind:state==='succeeded'?'run_succeeded':state==='stopped'?'run_stopped':'run_failed',summary:'Workflow attempt '+attemptId+': '+state,runId,attemptId,at:Date.now()};
   m.evidence.push(outcome);// Append, never rewrite: newer same-run outcomes supersede older ones in currentFailures.
   m.status=state==='needs_attention'?'blocked':state==='succeeded'&&!unresolvedFailure(m)?'implemented':'unstable';
   r.revision++;r.updatedAt=Date.now();r.history.push({revision:r.revision,reason:'Observed workflow attempt outcome; not independent verification',change:canonical({operation:'run-outcome',runId,attemptId,state,milestoneId:m.id,status:m.status}),at:r.updatedAt});this.save(r);
  });
 }
}
