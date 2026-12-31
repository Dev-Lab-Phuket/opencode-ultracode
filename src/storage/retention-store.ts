import type {Database} from 'bun:sqlite';
import {archiveFamilies,newestArchiveFamilies,archiveWithinBudget,classifyArchive,writeArchive,archiveLogicalSize} from './archives';
import type {Store} from './store';
import {releaseArchiveReferences} from './retention-files';
import {retentionPolicy,type RetentionPolicy} from './retention-policy';
import {collectWorkflowSources} from './workflow-sources';

export type RetentionClock=()=>number;
export const retentionDay=86400000;
const terminal=new Set(['succeeded','failed','stopped']);
/** Additive to schema 9/10. No event payload or polling timestamp is used as a clock. */
export function retentionTables(db:Database){db.transaction(()=>db.exec(`
 CREATE TABLE IF NOT EXISTS retention_runs(run_id TEXT PRIMARY KEY,settled_at INTEGER,first_seen_at INTEGER,details_expired_at INTEGER);
 CREATE TABLE IF NOT EXISTS retention_sweeps(id INTEGER PRIMARY KEY CHECK(id=1),last_sweep_at INTEGER NOT NULL,cursor INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS archive_sweeps(id INTEGER PRIMARY KEY CHECK(id=1),cursor INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS retention_cycle(id INTEGER PRIMARY KEY CHECK(id=1),active INTEGER NOT NULL,inspection_done INTEGER NOT NULL,archive_done INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS retention_refs_hash ON artifact_refs(hash);
 CREATE INDEX IF NOT EXISTS retention_reservations_hash ON artifact_reservations(hash);
 CREATE INDEX IF NOT EXISTS retention_calls_blob ON host_calls(blob);
 CREATE INDEX IF NOT EXISTS retention_results_blob ON attempt_results(blob);
 CREATE INDEX IF NOT EXISTS retention_deliveries_blob ON completion_deliveries(blob);
 `)).immediate();}
export function recordSettlement(store:Store,id:string,now=Date.now()){
 if(!terminal.has(store.head(id).state))return;
 store.db.query('INSERT INTO retention_runs(run_id,settled_at) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET settled_at=COALESCE(retention_runs.settled_at,excluded.settled_at)').run(id,now);
}
export function inspectionExpiredAt(store:Store,id:string):number|null {
 return (store.db.query('SELECT details_expired_at FROM retention_runs WHERE run_id=?').get(id) as {details_expired_at:number|null}|null)?.details_expired_at??null;
}
interface Candidate {id:string;rowid:number;state:string;settled_at:number|null;first_seen_at:number|null;details_expired_at:number|null}
function rows(store:Store,after=0,limit=-1):Candidate[]{return store.db.query('SELECT r.id,r.rowid,r.state,m.settled_at,m.first_seen_at,m.details_expired_at FROM runs r LEFT JOIN retention_runs m ON m.run_id=r.id WHERE r.rowid>? ORDER BY r.rowid LIMIT ?').all(after,limit) as Candidate[];}
function exists(store:Store,sql:string,id:string){return !!store.db.query(sql).get(id);}
/** Conservative physical-run fence, shared by reporting and mutation. Unknown states stay protected. */
export function inspectionSkip(store:Store,row:Candidate,policy:RetentionPolicy,now:number):string|null {
 if(!terminal.has(row.state))return 'RUN_NOT_SETTLED';
 if(store.runActive(row.id))return 'RUN_ACTIVE';
 if(row.details_expired_at!==null)return 'DETAILS_ALREADY_EXPIRED';
 if(exists(store,"SELECT 1 FROM host_calls WHERE run_id=? AND state NOT IN ('settled','cancelled') LIMIT 1",row.id))return 'UNSETTLED_CALL';
 if(exists(store,"SELECT 1 FROM attempts WHERE run_id=? AND state NOT IN ('settled','cancelled','not-created','stalled') LIMIT 1",row.id))return 'UNSETTLED_ATTEMPT';
 if(exists(store,"SELECT 1 FROM run_events WHERE run_id=? AND type IN ('AttemptUncertain','NotificationUncertain','WorkspaceChangeWarning') LIMIT 1",row.id))return 'UNCERTAIN_EFFECTS';
 if(exists(store,'SELECT 1 FROM artifact_reservations WHERE run_id=? LIMIT 1',row.id))return 'PENDING_RESERVATION';
 if(exists(store,"SELECT 1 FROM completion_deliveries WHERE run_id=? AND state!='accepted' LIMIT 1",row.id))return 'PENDING_DELIVERY';
 const age=row.settled_at??row.first_seen_at;
 if(age===null)return 'LEGACY_GRACE_NOT_OBSERVED';
 if(now-age<policy.inspectionDays*retentionDay)return 'INSPECTION_AGE';
 return null;
}
/** Keep only tiny presentation metadata; never copy tool arrays, diagnostics or arbitrary fields. */
export function expiredInspection(payload:string,now:number):string {
 let value:Record<string,unknown>;try{value=JSON.parse(payload);}catch{value={};}
 const kept:Record<string,unknown>={};
 for(const key of ['agentId','attemptId','state','observedAt'])if(typeof value[key]==='string')kept[key]=(value[key] as string).slice(0,256);
 if(value.model&&typeof value.model==='object')kept.model=Object.fromEntries(['providerID','id','variant'].flatMap(key=>{const v=(value.model as Record<string,unknown>)[key];return typeof v==='string'?[[key,v.slice(0,256)]]:[];}));
 if(value.usage&&typeof value.usage==='object')kept.usage=Object.fromEntries(['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','cost'].flatMap(key=>{const v=(value.usage as Record<string,unknown>)[key];return typeof v==='number'&&Number.isFinite(v)?[[key,v]]:[];}));
 return JSON.stringify({...kept,permissions:0,tools:[],incomplete:true,detailsExpiredAt:now});
}
function presentationTables(store:Store){return ['native_inspection','native_attempt_details'].filter(table=>store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));}
function replacements(store:Store,id:string,now:number){
 return presentationTables(store).flatMap(table=>(store.db.query('SELECT rowid,payload FROM '+table+' WHERE run_id=?').all(id) as {rowid:number;payload:string}[]).map(row=>({table,...row,next:table==='native_inspection'&&row.payload==='{}'?'{}':expiredInspection(row.payload,now)})));
}
export function inspectionEligibility(store:Store,setting:unknown=undefined,now=Date.now()){
 store.assertOwner();const policy=retentionPolicy(setting),skips:Record<string,number>={};let eligible=0,estimatedLogicalBytes=0,examined=0;
 for(const row of rows(store)){
  examined++;
  const skip=policy===false?'RETENTION_DISABLED':inspectionSkip(store,row,policy,now);
  const reason=skip??(policy!==false&&!archiveWithinBudget(store,{id:row.id,cursor:row.rowid,members:[{id:row.id,revision:1}]},policy)?'FAMILY_TOO_LARGE':null);
  if(reason){skips[reason]=(skips[reason]??0)+1;continue;}
  eligible++;for(const item of replacements(store,row.id,now))estimatedLogicalBytes+=Buffer.byteLength(item.payload)-Buffer.byteLength(item.next);
 }
 return {eligible,estimatedLogicalBytes,coverage:{scope:'store',examined,total:examined,limit:null,complete:true,continuation:false,estimate:'complete'},skippedReasons:Object.entries(skips).map(([reason,count])=>({reason,count}))};
}
export function lastRetentionSweep(store:Store){return store.db.query('SELECT last_sweep_at,cursor FROM retention_sweeps WHERE id=1').get() as {last_sweep_at:number;cursor:number}|null;}
/** The single synchronous owner-fenced maintenance runner; subsequent stages extend this boundary.
 * Quota admission is intentionally unchanged: over-capacity maintenance rolls back and reports capacity.
 */
export function runRetentionMaintenance(store:Store,setting:unknown=undefined,clock:RetentionClock=Date.now,ids?:string[],budgetMs=Infinity){
 if(retentionPolicy(setting)===false)return retentionBatch(store,setting,clock,ids);
 return store.retention(setting,clock,ids,budgetMs);
}
/** Internal fixed deletion plan; Store.retention supplies the non-growth fence.
 * `budgetMs` ends the inspection and archive phases early, each after at least one item; the cursors keep the rest.
 * Named families have no cursor, so they are always finished. */
export function retentionBatch(store:Store,setting:unknown=undefined,clock:RetentionClock=Date.now,ids?:string[],budgetMs=Infinity){
 const policy=retentionPolicy(setting),now=clock();store.assertOwner();
 if(policy===false)return {operation:'apply',dryRun:false,enabled:false,artifacts:{scanned:0,filesDeleted:0,bytesDeleted:0,protectedFiles:0,skippedEntries:0,failures:0,continuation:false},scripts:{scanned:0,filesDeleted:0,bytesDeleted:0,continuation:false,skippedReasons:[]},familiesArchived:0,attemptsArchived:0,archiveLogicalBytesFreed:0,archiveRemaining:0,detailsExpired:0,logicalBytesFreed:0,scanned:0,remaining:0,cursor:0,continuation:false,skippedReasons:[]};
 {
  const cycle=store.db.query('SELECT active,inspection_done,archive_done FROM retention_cycle WHERE id=1').get() as {active:number;inspection_done:number;archive_done:number}|null;
  const inspectionDone=!!cycle?.active&&!!cycle.inspection_done,archiveDone=!!cycle?.active&&!!cycle.archive_done;
  const newest=archiveDone&&!ids?new Set<string>():newestArchiveFamilies(store,policy.protectNewest);
  const prior=lastRetentionSweep(store),batch=inspectionDone?[]:rows(store,prior?.cursor??0,policy.familyBatch),skips:Record<string,number>={};let detailsExpired=0,logicalBytesFreed=0;
  const inspected:Candidate[]=[],inspectUntil=performance.now()+budgetMs;
  for(const candidate of batch){
   if(inspected.length&&performance.now()>=inspectUntil)break;inspected.push(candidate);
   // Legacy timestamps are first observed here, never by a read-only report.
   if(terminal.has(candidate.state)&&candidate.settled_at===null&&candidate.first_seen_at===null){store.db.query('INSERT INTO retention_runs(run_id,first_seen_at) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET first_seen_at=COALESCE(retention_runs.first_seen_at,excluded.first_seen_at)').run(candidate.id,now);candidate.first_seen_at=now;}
   const reason=inspectionSkip(store,candidate,policy,now);if(reason){skips[reason]=(skips[reason]??0)+1;continue;}
   if(!archiveWithinBudget(store,{id:candidate.id,cursor:candidate.rowid,members:[{id:candidate.id,revision:1}]},policy)){skips.FAMILY_TOO_LARGE=(skips.FAMILY_TOO_LARGE??0)+1;continue;}
   for(const item of replacements(store,candidate.id,now)){
    store.db.query('UPDATE '+item.table+' SET payload=? WHERE rowid=?').run(item.next,item.rowid);
    logicalBytesFreed+=Buffer.byteLength(item.payload)-Buffer.byteLength(item.next);
   }
   store.db.query('UPDATE retention_runs SET details_expired_at=? WHERE run_id=? AND details_expired_at IS NULL').run(now,candidate.id);detailsExpired++;
  }
  const end=inspected.at(-1)?.rowid??prior?.cursor??0;
  const remaining=inspectionDone?0:store.db.query('SELECT 1 FROM runs WHERE rowid>? LIMIT 1').get(end)?1:0;
  const cursor=remaining?end:0;
  store.db.query('INSERT INTO retention_sweeps VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET last_sweep_at=excluded.last_sweep_at,cursor=excluded.cursor').run(now,cursor);
  const archiveCursor=(store.db.query('SELECT cursor FROM archive_sweeps WHERE id=1').get() as {cursor:number}|null)?.cursor??0;
  const archiveBatch=archiveDone&&!ids?[]:archiveFamilies(store,archiveCursor,policy.familyBatch,ids,policy);let familiesArchived=0,attemptsArchived=0,archiveLogicalBytesFreed=0;
  const visited:typeof archiveBatch=[],archiveUntil=performance.now()+(ids?Infinity:budgetMs);
  for(const family of archiveBatch){if(visited.length&&performance.now()>=archiveUntil)break;visited.push(family);const result=classifyArchive(store,family,policy,now,!!ids,newest);if(result.reason){skips[result.reason]=(skips[result.reason]??0)+1;continue;}for(const archive of result.archives){const before=archiveLogicalSize(store,archive.physicalId);writeArchive(store,archive);archiveLogicalBytesFreed+=before-archiveLogicalSize(store,archive.physicalId);attemptsArchived++;}familiesArchived++;}
  for(const family of visited)if(family.members.some(member=>store.db.query('SELECT 1 FROM run_archives a WHERE a.run_id=? AND EXISTS(SELECT 1 FROM artifact_refs r WHERE r.run_id=a.run_id)').get(member.id))&&archiveWithinBudget(store,family,policy))for(const member of family.members)releaseArchiveReferences(store,member.id);
  const endArchive=visited.at(-1)?.cursor??archiveCursor,archiveRemaining=ids||archiveDone?0:store.db.query('SELECT 1 FROM retention_families WHERE sequence>? LIMIT 1').get(endArchive)?1:0;
  if(!ids)store.db.query('INSERT INTO retention_cycle VALUES(1,1,?,?) ON CONFLICT(id) DO UPDATE SET active=1,inspection_done=excluded.inspection_done,archive_done=excluded.archive_done').run(remaining?0:1,archiveRemaining?0:1);
  if(!ids)store.db.query('INSERT INTO archive_sweeps VALUES(1,?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor').run(archiveRemaining?endArchive:0);
  // Archiving drops a run's policy, so saved-workflow sources it alone referenced become reclaimable. Finding them reads
  // every snapshot, so a sweep does it once, as its archive phase ends.
  if(ids?familiesArchived:!archiveDone&&!archiveRemaining)collectWorkflowSources(store);
  return {operation:'apply',dryRun:false,enabled:true,detailsExpired,logicalBytesFreed,familiesArchived,attemptsArchived,archiveLogicalBytesFreed,archiveRemaining,scanned:inspected.length,remaining,cursor,continuation:remaining>0||archiveRemaining>0,skippedReasons:Object.entries(skips).map(([reason,count])=>({reason,count}))};
 }
}
