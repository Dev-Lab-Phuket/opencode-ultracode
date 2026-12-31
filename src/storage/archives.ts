import {readFileSync,openSync,closeSync,fstatSync,constants} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import type {Store,StoredRun} from './store';
import {retentionDefaults,type RetentionPolicy} from './retention-policy';
import {retentionDay} from './retention-store';
import {pendingLimitWaits} from '../supervisor/limit-waits';
import {redactDigest} from './lifecycle';


export interface RunArchive {
 version:1;physicalId:string;stableId:string;revision:number;identity:string;sourceHash:string;
 title:string;origin:string;workspace:string;scriptPath:string|null;state:string;
 agents:{total:number;succeeded:number;failed:number};retryCount:number;restartCount:number;
 bornAt:number|null;settledAt:number;archivedAt:number;replayAvailable:false;delivery:'accepted'|'none';
 summary:string;checks:{command:string;exitCode:number;outputExcerpt:string;source:string}[];roadmap:unknown;
}
export function archiveTables(store:Store){store.db.exec(`
 CREATE TABLE IF NOT EXISTS proposal_revisions(run_id TEXT NOT NULL,revision INTEGER NOT NULL,proposal_id TEXT NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(run_id,revision));
 CREATE INDEX IF NOT EXISTS retention_revision_physical ON proposal_revisions(proposal_id);
 CREATE INDEX IF NOT EXISTS retention_run_parent ON runs(parent);
 CREATE TABLE IF NOT EXISTS retention_families(sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,newest INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS retention_family_newest ON retention_families(newest DESC);
 CREATE TRIGGER IF NOT EXISTS retention_family_run AFTER INSERT ON runs BEGIN INSERT OR IGNORE INTO retention_families(id,newest) VALUES(NEW.id,NEW.rowid); END;
 CREATE TRIGGER IF NOT EXISTS retention_family_revision AFTER INSERT ON proposal_revisions BEGIN
 DELETE FROM retention_families WHERE id=NEW.proposal_id AND id!=NEW.run_id;
 INSERT INTO retention_families(id,newest) VALUES(NEW.run_id,COALESCE((SELECT rowid FROM runs WHERE id=NEW.proposal_id),0)) ON CONFLICT(id) DO UPDATE SET newest=MAX(newest,excluded.newest);
 END;
 `);
 // One additive migration only; background ticks never rebuild the history inventory.
 if(!store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retention_family_initialized'").get())store.db.transaction(()=>{store.db.exec(`
 INSERT OR IGNORE INTO retention_families(id,newest) SELECT COALESCE(p.run_id,r.id),MAX(r.rowid) FROM runs r LEFT JOIN proposal_revisions p ON p.proposal_id=r.id GROUP BY COALESCE(p.run_id,r.id);
 CREATE TABLE retention_family_initialized(id INTEGER PRIMARY KEY);
 `);}).immediate();
 // The triggers below keep owned_sessions complete once they exist, and they are created after the backfill, so the
 // backfill runs once. Repeating it on every open read every agent call (hundreds of MB in a large journal).
 const backfilled=!!store.db.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='retain_attempt_owner'").get();
 store.db.exec(`
 CREATE TABLE IF NOT EXISTS run_archives(run_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS owned_sessions(session_id TEXT PRIMARY KEY,run_id TEXT NOT NULL);
 ${backfilled?'':`INSERT OR IGNORE INTO owned_sessions SELECT session_id,run_id FROM host_calls WHERE session_id!='';
 INSERT OR IGNORE INTO owned_sessions SELECT session_id,run_id FROM attempts WHERE session_id!='';`}
 CREATE TRIGGER IF NOT EXISTS retain_call_owner AFTER INSERT ON host_calls WHEN NEW.session_id!='' BEGIN INSERT OR IGNORE INTO owned_sessions VALUES(NEW.session_id,NEW.run_id); END;
 CREATE TRIGGER IF NOT EXISTS retain_call_owner_update AFTER UPDATE OF session_id ON host_calls WHEN NEW.session_id!='' BEGIN INSERT OR IGNORE INTO owned_sessions VALUES(NEW.session_id,NEW.run_id); END;
 CREATE TRIGGER IF NOT EXISTS retain_attempt_owner AFTER INSERT ON attempts WHEN NEW.session_id!='' BEGIN INSERT OR IGNORE INTO owned_sessions VALUES(NEW.session_id,NEW.run_id); END;
 `);}
export function archivedRun(store:Store,id:string):RunArchive|null {const row=store.db.query('SELECT payload FROM run_archives WHERE run_id=?').get(id) as {payload:string}|null;return row?JSON.parse(row.payload):null;}
export function assertReplayAvailable(store:Store,id:string){if(archivedRun(store,id))throw Error('REPLAY_UNAVAILABLE: archived workflow history has expired; start an explicit fresh run');}
function table(store:Store,name:string){return !!store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);}
export interface ArchiveFamily {id:string;cursor:number;members:{id:string;revision:number}[];tooLarge?:boolean}
/** Default per-family ceilings; every maintenance path supplies its resolved policy. */
export const archiveBudget={members:retentionDefaults.familyMembers,rows:retentionDefaults.familyRows,bytes:retentionDefaults.familyBytes,artifactBytes:retentionDefaults.familyArtifactBytes};
export function newestArchiveFamilies(store:Store,count:number){return new Set((store.db.query('SELECT id FROM retention_families ORDER BY newest DESC LIMIT ?').all(count) as {id:string}[]).map(r=>r.id));}
export function archiveFamilies(store:Store,after=0,limit=100,ids?:string[],policy:RetentionPolicy=retentionDefaults):ArchiveFamily[]{
 const selected=ids?ids.map(id=>{const row=store.db.query('SELECT id,sequence FROM retention_families WHERE id=?').get(id) as {id:string;sequence:number}|null;if(!row)throw Error('RETENTION_FAMILY_NOT_FOUND: '+id);return row;}):store.db.query('SELECT id,sequence FROM retention_families WHERE sequence>? ORDER BY sequence LIMIT ?').all(after,limit) as {id:string;sequence:number}[];
 return selected.map(row=>{const members=store.db.query('SELECT proposal_id AS id,revision FROM proposal_revisions WHERE run_id=? ORDER BY revision LIMIT ?').all(row.id,policy.familyMembers+1) as {id:string;revision:number}[];return {id:row.id,cursor:row.sequence,members:members.length?members:[{id:row.id,revision:1}],tooLarge:members.length>policy.familyMembers};});
}
/** Indexed bounded probes before any payload parsing, result proof, or pruning. */
export function archiveWithinBudget(store:Store,family:ArchiveFamily,policy:RetentionPolicy=retentionDefaults){
 if(family.tooLarge)return false;let rows=0,bytes=0,artifacts=0;
 for(const member of family.members){
  for(const name of ['runs','host_calls','attempts','agents','run_events','attempt_results','native_inspection','native_attempt_details','completion_deliveries','rejected_calls','replay_budget','cpu_budget','workflow_approvals','artifact_refs','artifact_reservations','agent_worktrees']){
   if(!table(store,name))continue;
   const columns=(store.db.query('PRAGMA table_info('+name+')').all() as {name:string}[]).map(c=>c.name),expression=columns.map(c=>'COALESCE(length(CAST("'+c+'" AS BLOB)),0)').join('+');
   // LIMIT bounds visited subrecords; lengths do not materialize payload strings in JS.
   for(const item of store.db.query('SELECT '+expression+' AS bytes'+(name==='host_calls'?',COALESCE(bytes,0) AS artifact':'')+' FROM '+name+' WHERE '+(name==='runs'?'id':'run_id')+'=? LIMIT ?').iterate(member.id,policy.familyRows-rows+1) as Iterable<{bytes:number;artifact?:number}>){rows++;bytes+=item.bytes;artifacts+=item.artifact??0;if(rows>policy.familyRows||bytes>policy.familyBytes||artifacts>policy.familyArtifactBytes)return false;}
  }
  for(const item of store.db.query('SELECT length(CAST(t.text AS BLOB)) AS bytes FROM completion_deliveries d JOIN delivery_texts t ON t.id=d.id WHERE d.run_id=? LIMIT ?').iterate(member.id,policy.familyRows-rows+1) as Iterable<{bytes:number}>){rows++;bytes+=item.bytes;if(rows>policy.familyRows||bytes>policy.familyBytes)return false;}
 }
 return true;
}
/** Synchronous, bounded artifact proof: no await can race the final owner-fenced classifier. */
function outcome(store:Store,blob:string|null,bytes:number|null):boolean|null {
 if(!blob||!/^[a-f0-9]{64}$/.test(blob)||!Number.isSafeInteger(bytes)||bytes!<1||bytes!>1048576)return null;
 let fd:number|undefined;try{fd=openSync(join(store.root,'artifacts',blob),constants.O_RDONLY|constants.O_NOFOLLOW);const stat=fstatSync(fd);if(!stat.isFile()||stat.size!==bytes)return null;const text=readFileSync(fd);if(createHash('sha256').update(text).digest('hex')!==blob)return null;const value=JSON.parse(text.toString());return typeof value.ok==='boolean'?value.ok:null;}catch{return null;}finally{if(fd!==undefined)closeSync(fd);}
}
function has(store:Store,sql:string,id:string){return !!store.db.query(sql).get(id);}
export function archiveLogicalSize(store:Store,id:string){let n=0;for(const name of ['runs','host_calls','attempts','agents','run_events','attempt_results','native_inspection','native_attempt_details','completion_deliveries','rejected_calls','replay_budget','cpu_budget','workflow_approvals']){if(!table(store,name))continue;const columns=(store.db.query('PRAGMA table_info('+name+')').all() as {name:string}[]).map(c=>c.name);const expression=columns.map(c=>'COALESCE(length(CAST("'+c+'" AS BLOB)),0)').join('+');n+=(store.db.query('SELECT COALESCE(SUM('+expression+'),0) AS n FROM '+name+' WHERE '+(name==='runs'?'id':'run_id')+'=?').get(id) as {n:number}).n;}
 n+=(store.db.query('SELECT COALESCE(SUM(length(CAST(t.text AS BLOB))),0) AS n FROM delivery_texts t JOIN completion_deliveries d ON d.id=t.id WHERE d.run_id=?').get(id) as {n:number}).n;
 n+=(store.db.query('SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS n FROM run_archives WHERE run_id=?').get(id) as {n:number}).n;return n;}
export function classifyArchive(store:Store,family:ArchiveFamily,policy:RetentionPolicy,now:number,explicit=false,newest?:Set<string>):{reason:string|null;archives:RunArchive[];estimatedLogicalBytes:number}{
 const denied=(reason:string)=>({reason,archives:[],estimatedLogicalBytes:0});
 if(family.tooLarge||family.members.length>policy.familyMembers)return denied('FAMILY_TOO_LARGE');
 const archived=family.members.filter(m=>has(store,'SELECT 1 FROM run_archives WHERE run_id=?',m.id)).length;
 if(archived===family.members.length)return denied('ALREADY_ARCHIVED');
 if(archived)return denied('PARTIAL_ARCHIVE');
 // A run settles before its delivery is recorded, so its state alone does not prove it is finished.
 if(family.members.some(m=>store.runActive(m.id)))return denied('RUN_ACTIVE');
 const latest=store.db.query('SELECT id,state FROM runs WHERE id=?').get(family.members.at(-1)!.id) as {id:string;state:string};
 if(!explicit&&latest.state!=='succeeded')return denied('LATEST_NOT_SUCCEEDED');
 if(!explicit&&(newest??newestArchiveFamilies(store,policy.protectNewest)).has(family.id))return denied('NEWEST_PROTECTED');
 if(!archiveWithinBudget(store,family,policy))return denied('FAMILY_TOO_LARGE');
 const archives:RunArchive[]=[];let before=0;
 for(const member of family.members){
  const row:StoredRun=store.get(member.id),id=row.id;
  if(!['succeeded','failed','stopped'].includes(row.state))return denied('RUN_NOT_SETTLED');
  if(row.parent||has(store,'SELECT 1 FROM runs WHERE parent=? LIMIT 1',id))return denied('DEPENDENT_LINEAGE');
  if(has(store,"SELECT 1 FROM host_calls WHERE run_id=? AND state NOT IN ('settled','cancelled') LIMIT 1",id))return denied('UNSETTLED_CALL');
  if(has(store,"SELECT 1 FROM attempts WHERE run_id=? AND state NOT IN ('settled','cancelled','not-created','stalled') LIMIT 1",id))return denied('UNSETTLED_ATTEMPT');
  if(has(store,'SELECT 1 FROM artifact_reservations WHERE run_id=? LIMIT 1',id))return denied('PENDING_RESERVATION');
  if(has(store,"SELECT 1 FROM completion_deliveries WHERE run_id=? AND state!='accepted' LIMIT 1",id))return denied('PENDING_DELIVERY');
  if(has(store,"SELECT 1 FROM run_events WHERE run_id=? AND type IN ('AttemptUncertain','NotificationUncertain','WorkspaceChangeWarning') LIMIT 1",id))return denied('UNCERTAIN_EFFECTS');
  if(pendingLimitWaits(store,id).length)return denied('PENDING_PROVIDER_CONTINUATION');
  if(table(store,'agent_worktrees')&&has(store,"SELECT 1 FROM agent_worktrees WHERE run_id=? AND COALESCE(json_extract(payload,'$.state'),'unknown')!='removed' LIMIT 1",id))return denied('ISOLATION_RISK');
  const metadata=store.db.query('SELECT settled_at,first_seen_at FROM retention_runs WHERE run_id=?').get(id) as {settled_at:number|null;first_seen_at:number|null}|null;
  const settled=metadata?.settled_at??metadata?.first_seen_at;
  if(settled==null)return denied('LEGACY_GRACE_NOT_OBSERVED');
  if(!explicit&&now-settled<policy.successfulDays*retentionDay)return denied('SUCCESSFUL_AGE');
  const delivery=has(store,"SELECT 1 FROM completion_deliveries WHERE run_id=? AND state='accepted'",id);
  // Older failed attempts are legitimate members of a successfully completed retry family.
  if(!explicit&&id===latest.id&&!delivery)return denied('COMPLETION_NOT_ACCEPTED');
  let succeeded=0,failed=0;
  const calls=store.calls(id);if(calls.length!==row.calls)return denied('CALL_EVIDENCE_UNAVAILABLE');
  for(const call of calls){const ok=outcome(store,call.blob,call.bytes);if(ok===null){if(explicit&&call.state==='cancelled'){failed++;continue;}return denied('CALL_EVIDENCE_UNAVAILABLE');}if(ok)succeeded++;else failed++;}
  if(!explicit&&id===latest.id&&failed)return denied('UNSUCCESSFUL_AGENTS');
  let snapshot:Record<string,unknown>;try{snapshot=JSON.parse(row.snapshot);}catch{return denied('SNAPSHOT_UNREADABLE');}
  if(typeof snapshot.origin!=='string'||typeof snapshot.workspace!=='string'||typeof snapshot.source!=='string')return denied('IDENTITY_UNAVAILABLE');
  const binding=store.db.query('SELECT roadmap_id,milestone_id FROM roadmap_runs WHERE run_id=?').get(family.id) as {roadmap_id:string;milestone_id:string}|null;
  if(binding){const proof=store.db.query('SELECT payload FROM roadmaps WHERE id=?').get(binding.roadmap_id) as {payload:string}|null;try{const milestone=JSON.parse(proof!.payload).milestones.find((m:{id:string})=>m.id===binding.milestone_id);if(!milestone||!['verified','skipped'].includes(milestone.status))return denied('ROADMAP_REPLAY_REQUIRED');}catch{return denied('ROADMAP_EVIDENCE_UNAVAILABLE');}}
  const title=store.db.query("SELECT json_extract(payload,'$.title') AS title FROM run_events WHERE run_id=? AND type='WorkflowTitled' ORDER BY seq DESC LIMIT 1").get(id) as {title:string}|null;
  const times=table(store,'view_times')?store.db.query('SELECT created_at FROM view_times WHERE run_id=?').get(id) as {created_at:number}|null:null;
  const restartCount=(store.db.query("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'").get(id) as {n:number}).n;
  const errors=store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('RunSettled','ServiceBlocked') ORDER BY seq DESC LIMIT 1").get(id) as {type:string;payload:string}|null;
  let summary='';if(errors){const terminal=JSON.parse(errors.payload),error=errors.type==='ServiceBlocked'?terminal.message:terminal.error;const message=typeof error==='string'?error:error&&typeof error==='object'&&typeof error.message==='string'?error.message:'';summary=String(redactDigest(message)).slice(0,1024);}
  const checks=(store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='VerificationFailed' ORDER BY seq DESC LIMIT 20").all(id) as {payload:string}[]).map(r=>{const v=JSON.parse(r.payload);return {command:String(v.command).slice(0,512),exitCode:Number(v.exitCode),outputExcerpt:String(v.outputExcerpt??'').slice(0,256),source:String(v.source??'').slice(0,256)};});
  archives.push({version:1,physicalId:id,stableId:family.id,revision:member.revision,identity:row.identity,sourceHash:createHash('sha256').update(snapshot.source).digest('hex'),title:String(title?.title??'Workflow').slice(0,160),origin:snapshot.origin,workspace:snapshot.workspace,scriptPath:typeof snapshot.scriptPath==='string'?snapshot.scriptPath:null,state:row.state,agents:{total:calls.length,succeeded,failed},retryCount:member.revision-1,restartCount,bornAt:times?.created_at??null,settledAt:settled,archivedAt:now,replayAvailable:false,delivery:delivery?'accepted':'none',summary,checks,roadmap:binding});before+=archiveLogicalSize(store,id);
 }
 return {reason:null,archives,estimatedLogicalBytes:Math.max(0,before-archives.reduce((n,a)=>n+Buffer.byteLength(JSON.stringify(a))*2,0))};
}
/** Called only within the maintenance transaction after the shared classifier, with no intervening await. */
export function writeArchive(store:Store,archive:RunArchive){
 const id=archive.physicalId;
 store.db.query('INSERT INTO run_archives VALUES(?,?)').run(id,JSON.stringify(archive));
 // Trigger/backfill ownership is independent of calls, including superseded physical attempts.
 store.db.query("INSERT OR IGNORE INTO owned_sessions SELECT session_id,run_id FROM attempts WHERE run_id=? AND session_id!=''").run(id);
 const deliveries=store.db.query('SELECT id FROM completion_deliveries WHERE run_id=?').all(id) as {id:string}[];
 for(const d of deliveries)store.db.query('DELETE FROM delivery_texts WHERE id=?').run(d.id);
 for(const name of ['host_calls','attempts','agents','attempt_results','native_inspection','native_attempt_details','completion_deliveries','rejected_calls','replay_budget','cpu_budget','workflow_approvals'])if(table(store,name))store.db.query('DELETE FROM '+name+' WHERE run_id=?').run(id);
 // Roadmap event proof is compact and independently retained in addition to roadmap tables.
 store.db.query("DELETE FROM run_events WHERE run_id=? AND type NOT IN ('RoadmapBound','RoadmapCompletionVerified','RoadmapCompletionRejected','RoadmapReportingDisabled')").run(id);
 store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify({archived:true,archivedAt:archive.archivedAt,replayAvailable:false,origin:archive.origin,workspace:archive.workspace,title:archive.title}),id);
 store.db.query('INSERT INTO retention_runs(run_id,details_expired_at) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET details_expired_at=excluded.details_expired_at').run(id,archive.archivedAt);
 store.db.query('INSERT INTO retention_audit(run_id,action) VALUES(?,?)').run(id,'archive-v1:'+archive.archivedAt);
 // Reference release runs once after the complete archive batch.
}
export function archiveEligibility(store:Store,policy:RetentionPolicy|false,now:number,ids?:string[]){
 const skips:Record<string,number>={};let eligible=0,estimatedLogicalBytes=0;
 const families=archiveFamilies(store,0,100,ids,policy===false?retentionDefaults:policy),newest=policy===false?new Set<string>():newestArchiveFamilies(store,policy.protectNewest);
 const total=ids?ids.length:(store.db.query('SELECT COUNT(*) AS n FROM retention_families').get() as {n:number}).n;
 const complete=families.length===total;
 for(const family of families.filter(f=>!ids||ids.includes(f.id))){const result=policy===false?{reason:'RETENTION_DISABLED',estimatedLogicalBytes:0}:classifyArchive(store,family,policy,now,!!ids,newest);if(result.reason)skips[result.reason]=(skips[result.reason]??0)+1;else{eligible++;estimatedLogicalBytes+=result.estimatedLogicalBytes;}}
 return {eligible,estimatedLogicalBytes,coverage:{scope:ids?'selected':'store',examined:families.length,total,limit:100,complete,continuation:!complete,estimate:complete?'complete':'lower-bound'},skippedReasons:Object.entries(skips).map(([reason,count])=>({reason,count})),referencesPreservedReason:'REGISTERED_REFERENCE_OR_PENDING_POINTER'};
}
