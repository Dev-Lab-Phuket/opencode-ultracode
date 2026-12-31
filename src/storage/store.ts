import {Database} from 'bun:sqlite';
import {archiveTables} from './archives';
import {constants} from 'node:fs';
import {mkdir,realpath,lstat,chmod,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {canonical,parseJSON} from '../contracts/json';
import {privatePath,pinnedDirectory} from './paths';
import {publishAt} from './publication';
import {retentionTables,recordSettlement,retentionBatch,type RetentionClock} from './retention-store';
import {collectArtifacts,closeArtifactScan} from './retention-files';
import {collectArchiveScripts,closeScriptScan} from './retention-scripts';
import {retentionPolicy} from './retention-policy';
import {retentionFaults} from './retention-faults';
import {migrateInlineCatalogs} from './workflow-sources';
import {roadmapHistoryTable,migrateRoadmapHistories} from '../roadmap/history';
export const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
export const bytesHash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
export interface BlobRef {hash:string;bytes:number}
export interface Owner {epoch:number;token:string;pid:number}
export interface StoredRun {id:string;identity:string;snapshot:string;state:string;generation:number;seq:number;calls:number;attempts:number;parent:string|null}
/** Run row without its snapshot; origin and workspace come from the covering run-header index. */
export interface RunHead extends Omit<StoredRun,'snapshot'> {origin:string|null;workspace:string|null}
// Snapshots can approach the 1 MiB JSON limit, so scalar columns stored after them would otherwise cost a
// read of every overflow page. The covering index lets status, events and session filters skip the snapshot.
const RUN_HEAD_INDEX="CREATE INDEX IF NOT EXISTS runs_head ON runs(id,state,generation,seq,calls,attempts,parent,identity,json_extract(snapshot,'$.origin'),json_extract(snapshot,'$.workspace'))";
const RUN_HEAD_COLUMNS="id,identity,state,generation,seq,calls,attempts,parent,json_extract(snapshot,'$.origin') AS origin,json_extract(snapshot,'$.workspace') AS workspace";
export interface CallRow {run_id:string;ordinal:number;op_hash:string;spec:string;attempt_id:string;session_id:string;input_id:string;state:string;blob:string|null;bytes:number|null;release_seq:number|null;owner_epoch:number}
export interface StoreLimits {journal:number;artifacts:number;project:number}
const defaults={journal:128*1024*1024,artifacts:256*1024*1024,project:2*1024*1024*1024};
export const DEFAULT_PROJECT_CAPACITY=defaults.project;
export function projectCapacity(value:unknown=DEFAULT_PROJECT_CAPACITY):number {if(!Number.isSafeInteger(value)||(value as number)<2*1024*1024||(value as number)>1024**4)throw Error('PROJECT_CAPACITY_BYTES: expected an integer byte count from 2097152 (2 MiB) to 1099511627776 (1 TiB)');return value as number;}
export function capacityError(error:unknown):boolean {return (error as {code?:string})?.code==='SQLITE_FULL'||String(error).includes('PROJECT_PHYSICAL_QUOTA');}
/**
 * Switch a journal to WAL, including stores created in rollback mode. A filesystem without shared-memory support
 * keeps a rollback journal (still fully durable), so the store always opens.
 */
export function walMode(db:Database):boolean{
 if((db.query('PRAGMA journal_mode=WAL').get() as {journal_mode:string}).journal_mode==='wal')return true;
 db.exec('PRAGMA journal_mode=DELETE');return false;
}
function capacityFailure(error:unknown):Error {return Object.assign(new Error('PROJECT_CAPACITY: SQLite storage is full; increase projectCapacityBytes or free disk space. Original error: '+String(error),{cause:error}),{code:'SQLITE_FULL',recoverable:true});}
/** Writes through a connection whose project moved to a newer plugin version in this process. */
export const HANDED_OVER='ULTRACODE_HANDED_OVER: a newer Ultracode version now runs this project; reload this location (or run /reload) to use it.';
export class Store {
 readonly db:Database;owner?:Owner;private poisoned=false;private fatalError?:unknown;private savepoint=0;private frames:{name:string;aborted?:unknown}[]=[];
 digests=true;roadmaps=true;retentionGeneration=0;
 /** Character budget for the result JSON in completion reports; inspect keeps the full result. */
 completionResultChars=8000;
 /** Agent prompts above this many characters are named in completion reports; 0 disables. */
 promptWarningChars=20000;
 readonly retentionInvalidators=new Set<()=>void>();
 retentionClock:()=>number=Date.now;
 /** Runs still executing, delivering or reporting: maintenance skips them instead of waiting for them. */
 runActive:(id:string)=>boolean=()=>false;
 private readers=0;private maintaining=false;private deletionBaseline?:{pages:number;artifacts:number};
 private accountedArtifacts(){return (this.db.query('SELECT COALESCE(SUM(bytes),0) AS n FROM (SELECT bytes FROM artifact_refs UNION ALL SELECT bytes FROM artifact_reservations)').get() as {n:number}).n;}
 /** Closed maintenance entry: no caller-supplied callback can obtain quota relief. */
 retention(setting:unknown,clock:RetentionClock,ids?:string[],budgetMs=Infinity){return this.withMaintenance(()=>{
  if(this.db.inTransaction)throw Error('RETENTION_OPEN_TRANSACTION');
   if(ids){closeArtifactScan(this);closeScriptScan(this);}
  this.deletionBaseline={pages:(this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count,artifacts:this.accountedArtifacts()};
  let result:ReturnType<typeof retentionBatch>;try{result=this.transaction(()=>retentionBatch(this,setting,clock,ids,budgetMs));}finally{this.deletionBaseline=undefined;}
  retentionFaults.get(this)?.('after-commit');if(result.detailsExpired||result.familiesArchived){this.retentionGeneration++;for(const invalidate of this.retentionInvalidators)invalidate();}const artifacts=collectArtifacts(this,setting),policy=retentionPolicy(setting),scripts=collectArchiveScripts(this,policy===false?0:policy.familyBatch);const continuation=result.continuation||artifacts.continuation||scripts.continuation;if(!ids&&!continuation){this.deletionBaseline={pages:(this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count,artifacts:this.accountedArtifacts()};try{this.transaction(()=>this.db.query('UPDATE retention_cycle SET active=0 WHERE id=1').run());}finally{this.deletionBaseline=undefined;}closeScriptScan(this);closeArtifactScan(this);}return {...result,artifacts,scripts,continuation};
 });}
 /** One batch of the inline saved-workflow catalog migration. Rewrites only shrink snapshots, so like retention it
  * may run over capacity but never grows the journal. */
 migrateCatalogs(cursor:number,limit:number){return this.withMaintenance(()=>{
  if(this.db.inTransaction)throw Error('RETENTION_OPEN_TRANSACTION');
  this.deletionBaseline={pages:(this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count,artifacts:this.accountedArtifacts()};
  try{return this.transaction(()=>migrateInlineCatalogs(this,cursor,limit));}finally{this.deletionBaseline=undefined;}
 });}
 /** Store-local exclusion for retention/GC; synchronous maintenance never holds this across await. */
 get maintenanceBusy(){return this.readers>0||this.maintaining;}
 async withRetentionRead<T>(read:()=>Promise<T>):Promise<T>{if(this.maintaining)throw Error('RETENTION_BUSY');this.readers++;try{return await read();}finally{this.readers--;}}
 withMaintenance<T>(mutate:()=>T):T {if(this.successor)throw Error(HANDED_OVER);this.assertOwner();if(this.maintenanceBusy)throw Error('RETENTION_BUSY');this.maintaining=true;try{return mutate();}finally{this.maintaining=false;}}
 private constructor(readonly root:string,readonly project:string,readonly limits:StoreLimits){
  this.db=new Database(join(root,'journal.sqlite'),{create:true,strict:true});
  const version=(this.db.query('PRAGMA user_version').get() as {user_version:number}).user_version;const existing=!!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();if(![9,10].includes(version)&&(version!==0||existing)){this.db.close();throw Error('SCHEMA_RESET_REQUIRED: journal schema '+version+' is unsupported; supported schemas are 9 and 10.');}
  this.db.exec('PRAGMA busy_timeout=1000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-2048');
  const page=(this.db.query('PRAGMA page_size').get() as {page_size:number}).page_size,maxPages=Math.max(1,Math.floor((limits.project-65536)/((page+16)*3)));
  // Write-ahead log: commits append to journal.sqlite-wal instead of creating and deleting a rollback journal for every
  // transaction, which floods the macOS file-event service. synchronous=FULL keeps every commit durable. Checkpoints
  // keep the log within the physical envelope the rollback journal had (at most one database's worth of pages), and
  // the log file is reused at that size rather than truncated after every checkpoint.
  const checkpoint=Math.max(16,Math.min(1000,Math.floor(maxPages/2)));
  this.db.exec('PRAGMA wal_autocheckpoint='+checkpoint+'; PRAGMA journal_size_limit='+checkpoint*(page+24));
  this.wal=walMode(this.db);if(!this.wal)this.db.exec('PRAGMA journal_size_limit=0');
  this.db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
  this.db.exec('PRAGMA max_page_count='+maxPages);
  this.db.exec(`
  CREATE TABLE IF NOT EXISTS owners(project TEXT PRIMARY KEY,epoch INTEGER NOT NULL,pid INTEGER NOT NULL,token TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,identity TEXT NOT NULL,snapshot TEXT NOT NULL,state TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1,seq INTEGER NOT NULL DEFAULT 0,calls INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,parent TEXT);
  CREATE TABLE IF NOT EXISTS run_events(run_id TEXT NOT NULL,seq INTEGER NOT NULL,generation INTEGER NOT NULL,owner_epoch INTEGER NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,seq));
  CREATE TABLE IF NOT EXISTS host_calls(run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,op_hash TEXT NOT NULL,spec TEXT NOT NULL,attempt_id TEXT NOT NULL,session_id TEXT NOT NULL,input_id TEXT NOT NULL,state TEXT NOT NULL,blob TEXT,bytes INTEGER,release_seq INTEGER,owner_epoch INTEGER NOT NULL,PRIMARY KEY(run_id,ordinal));
  CREATE TABLE IF NOT EXISTS agents(run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,agent_id TEXT NOT NULL,PRIMARY KEY(run_id,ordinal));
  CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,session_id TEXT NOT NULL,input_id TEXT NOT NULL,state TEXT NOT NULL,owner_epoch INTEGER NOT NULL,native_start_seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS workflow_approvals(run_id TEXT PRIMARY KEY,identity TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS completion_deliveries(id TEXT PRIMARY KEY,run_id TEXT UNIQUE NOT NULL,state TEXT NOT NULL,blob TEXT NOT NULL,bytes INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS artifact_refs(run_id TEXT NOT NULL,hash TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(run_id,hash));`);
  this.db.exec('CREATE TABLE IF NOT EXISTS artifact_reservations(run_id TEXT NOT NULL,hash TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(run_id,hash))');
  this.db.exec('CREATE TABLE IF NOT EXISTS rejected_calls(run_id TEXT NOT NULL,ordinal INTEGER NOT NULL,op_hash TEXT NOT NULL,message TEXT NOT NULL,release_seq INTEGER,PRIMARY KEY(run_id,ordinal))');
  this.db.exec('CREATE TABLE IF NOT EXISTS attempt_results(attempt_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,blob TEXT NOT NULL,bytes INTEGER NOT NULL)');
  this.db.exec('CREATE TABLE IF NOT EXISTS replay_budget(run_id TEXT PRIMARY KEY,reconstructions INTEGER NOT NULL)');
  this.db.exec('CREATE TABLE IF NOT EXISTS cpu_budget(run_id TEXT PRIMARY KEY,live_ms REAL NOT NULL DEFAULT 0,replay_ms REAL NOT NULL DEFAULT 0,grant_ms REAL NOT NULL DEFAULT 0,grant_kind TEXT NOT NULL DEFAULT \'live\')');
  this.db.exec('CREATE TABLE IF NOT EXISTS run_dismissals(run_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL)');
  this.db.transaction(()=>{this.db.exec(`CREATE TABLE IF NOT EXISTS retention_audit(id INTEGER PRIMARY KEY,run_id TEXT NOT NULL,action TEXT NOT NULL);CREATE TABLE IF NOT EXISTS delivery_texts(id TEXT PRIMARY KEY,text TEXT NOT NULL);CREATE TABLE IF NOT EXISTS roadmaps(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS roadmap_selections(session_id TEXT PRIMARY KEY,roadmap_id TEXT NOT NULL REFERENCES roadmaps(id));CREATE TABLE IF NOT EXISTS roadmap_runs(run_id TEXT PRIMARY KEY,roadmap_id TEXT NOT NULL REFERENCES roadmaps(id),milestone_id TEXT NOT NULL);CREATE TABLE IF NOT EXISTS roadmap_run_observations(attempt_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,state TEXT NOT NULL);PRAGMA user_version=10`);}).immediate();
  retentionTables(this.db);archiveTables(this);
  this.db.exec('CREATE TABLE IF NOT EXISTS workflow_sources(hash TEXT PRIMARY KEY,source TEXT NOT NULL)');
  this.db.exec(roadmapHistoryTable);
  try{migrateRoadmapHistories(this.db);}catch{}
  // Additive and optional: a store that cannot build the index (for example over capacity) keeps working unindexed.
  try{this.db.exec(RUN_HEAD_INDEX);this.headIndexed=true;}catch{this.headIndexed=false;}
 }
 private headIndexed=false;
 /** True when the journal runs in WAL mode; false keeps the rollback journal on filesystems without shared memory. */
 wal=false;
 /** Fold the write-ahead log into journal.sqlite and empty it, so the database file holds every committed write. */
 checkpoint(){if(this.wal)this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get();}
 /** Table expression for run-header reads; uses the covering index when it exists. */
 get runHeads(){return this.headIndexed?'runs INDEXED BY runs_head':'runs';}
 head(id:string):RunHead {const row=this.db.query('SELECT '+RUN_HEAD_COLUMNS+' FROM '+this.runHeads+' WHERE id=?').get(id) as RunHead|null;if(!row)throw Error('RUN_NOT_FOUND');return row;}
 static async open(projectPath:string,dataParent:string,limits:Partial<StoreLimits>={}):Promise<Store>{
  if(limits.project!==undefined)projectCapacity(limits.project);
  const project=await realpath(projectPath),parent=await privatePath(dataParent);
  // Caller supplies plugin-owned data parent, not arbitrary files inside the project.
  if((await lstat(parent)).isSymbolicLink())throw Error('STORAGE_SYMLINK');
  const root=join(parent,bytesHash(project));await mkdir(root,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  if((await lstat(root)).isSymbolicLink())throw Error('STORAGE_SYMLINK');await chmod(root,0o700);
  const artifacts=join(root,'artifacts');await mkdir(artifacts,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  if((await lstat(artifacts)).isSymbolicLink())throw Error('STORAGE_SYMLINK');await chmod(artifacts,0o700);
  const dbpath=join(root,'journal.sqlite');const fd=await open(dbpath,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);await fd.close();await chmod(dbpath,0o600);
  return new Store(root,project,{...defaults,...limits});
 }
 acquire(takeover?:Owner):Owner {
  if(this.successor)throw Error(HANDED_OVER);
  const token=randomUUID();let owner:Owner;
  this.db.transaction(()=>{
   const old=this.db.query('SELECT * FROM owners WHERE project=?').get(this.project) as {epoch:number;pid:number;token:string}|null;
   // A plugin version handing the project over in this process may fail to release; its successor takes over that exact row.
   const handedOver=!!takeover&&old?.pid===process.pid&&old.epoch===takeover.epoch&&old.token===takeover.token;
   if(old&&old.pid>0&&!handedOver){try{process.kill(old.pid,0);throw Error('OWNER_ALIVE');}catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')throw e;}}
   owner={epoch:(old?.epoch??0)+1,pid:process.pid,token};
   this.db.query('INSERT INTO owners VALUES(?,?,?,?) ON CONFLICT(project) DO UPDATE SET epoch=excluded.epoch,pid=excluded.pid,token=excluded.token').run(this.project,owner.epoch,owner.pid,owner.token);
  }).immediate();this.owner=owner!;return owner!;
 }
 assertOwner():Owner {
  // A handed-over connection answers for the current owner (looked up at call time, so chains of handovers resolve).
  if(this.successor){const next=this.successor();if(!next||next===this)throw Error('OWNER_UNAVAILABLE');return next.assertOwner();}
  if(this.poisoned||!this.owner)throw Error('OWNER_UNAVAILABLE');
  const row=this.db.query('SELECT epoch,pid,token FROM owners WHERE project=?').get(this.project) as Owner|null;
  if(!row||row.epoch!==this.owner.epoch||row.token!==this.owner.token||row.pid!==process.pid)throw Error('STALE_OWNER');return this.owner;
 }
 transaction<T>(fn:()=>T):T {
  const nested=this.db.inTransaction,name='uc_'+(++this.savepoint),frame:{name:string;aborted?:unknown}={name};let began=false;
  try{
   if(this.successor)throw Error(HANDED_OVER);this.assertOwner();if(this.frames.some(active=>active.aborted))throw this.frames.find(active=>active.aborted)!.aborted;
   const pageSize=(this.db.query('PRAGMA page_size').get() as {page_size:number}).page_size,artifactBytes=(this.db.query('SELECT COALESCE(SUM(bytes),0) AS n FROM (SELECT bytes FROM artifact_refs UNION ALL SELECT bytes FROM artifact_reservations)').get() as {n:number}).n;this.db.exec('PRAGMA max_page_count='+Math.max(1,Math.floor((this.limits.project-artifactBytes*2-65536)/((pageSize+16)*3))));
   this.db.exec(nested?'SAVEPOINT '+name:'BEGIN IMMEDIATE');began=true;this.frames.push(frame);
   const result=fn();if(frame.aborted)throw frame.aborted;if(this.poisoned)throw this.fatalError??Error('OWNER_UNAVAILABLE');
   const page=(this.db.query('PRAGMA page_size').get() as {page_size:number}).page_size,count=(this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count,reserved=(this.db.query('SELECT COALESCE(SUM(bytes),0) AS n FROM (SELECT bytes FROM artifact_refs UNION ALL SELECT bytes FROM artifact_reservations)').get() as {n:number}).n;if(count>Math.floor((this.limits.project-reserved*2-65536)/((page+16)*3))){if(!this.deletionBaseline)throw Error('PROJECT_PHYSICAL_QUOTA');if(count>this.deletionBaseline.pages||reserved>this.deletionBaseline.artifacts)throw Error('RETENTION_GROWTH_REFUSED');}
   this.db.exec(nested?'RELEASE '+name:'COMMIT');return result;
  }catch(error){
   let rolledBack=!began;
   const unsafeOuter=nested&&this.frames.length===1&&began&&!this.db.inTransaction;
   if(began)try{if(this.db.inTransaction){this.db.exec(nested?'ROLLBACK TO '+name:'ROLLBACK');if(nested)this.db.exec('RELEASE '+name);}else{for(const active of this.frames)active.aborted=error;
     // SQLITE_FULL may roll back the entire SQLite transaction, including parent savepoints.
     // Recreate rollback-only parent scopes so a caller catching the inner failure cannot
     // accidentally autocommit later writes. The parent still throws the original failure.
     const parents=this.frames.slice(0,-1);if(parents.length){this.db.exec('BEGIN IMMEDIATE');for(const parent of parents.slice(1))this.db.exec('SAVEPOINT '+parent.name);}
    }rolledBack=true;}catch{rolledBack=false;}
   if(!rolledBack||unsafeOuter||((error as {code?:string})?.code?.startsWith('SQLITE')&&!capacityError(error))){this.poisoned=true;this.fatalError??=error;}
   if(capacityError(error)&&rolledBack&&!this.poisoned)throw capacityFailure(error);throw error;
  }finally{if(began)this.frames.pop();}
 }
 event(runId:string,type:string,payload:unknown):void {
  const owner=this.assertOwner(),run=this.head(runId),text=canonical(payload);
  const size=(this.db.query('SELECT COALESCE(SUM(length(CAST(payload AS BLOB))+length(type)+128),0) AS n FROM run_events WHERE run_id=?').get(runId) as {n:number}).n;
  if(size+Buffer.byteLength(text)+type.length+128>this.limits.journal)throw Error('JOURNAL_QUOTA');
  this.db.query('INSERT INTO run_events VALUES(?,?,?,?,?,?)').run(runId,run.seq+1,run.generation,owner.epoch,type,text);
  this.db.query('UPDATE runs SET seq=seq+1 WHERE id=?').run(runId);
  if(['RunSettled','ControlSettled','ServiceBlocked'].includes(type))recordSettlement(this,runId,this.retentionClock());
 }
 get(id:string):StoredRun {const row=this.db.query('SELECT * FROM runs WHERE id=?').get(id) as StoredRun|null;if(!row)throw Error('RUN_NOT_FOUND');return row;}
 calls(id:string):CallRow[]{return this.db.query('SELECT * FROM host_calls WHERE run_id=? ORDER BY ordinal').all(id) as CallRow[];}
 call(id:string,ordinal:number):CallRow|undefined{return this.db.query('SELECT * FROM host_calls WHERE run_id=? AND ordinal=?').get(id,ordinal) as CallRow|undefined;}
 async artifact(runId:string,value:unknown):Promise<BlobRef>{return this.withRetentionRead(()=>this.artifactDetails(runId,value));}
 private async artifactDetails(runId:string,value:unknown):Promise<BlobRef>{
  if(this.maintaining)throw Error('RETENTION_BUSY');
  this.assertOwner();const text=canonical(value),ref={hash:bytesHash(text),bytes:Buffer.byteLength(text)};
  this.transaction(()=>{
   const existing=this.db.query('SELECT 1 FROM artifact_refs WHERE run_id=? AND hash=? UNION SELECT 1 FROM artifact_reservations WHERE run_id=? AND hash=?').get(runId,ref.hash,runId,ref.hash);if(existing)return;
   const usage=(this.db.query('SELECT COALESCE(SUM(bytes),0) AS n FROM (SELECT bytes FROM artifact_refs WHERE run_id=? UNION ALL SELECT bytes FROM artifact_reservations WHERE run_id=?)').get(runId,runId) as {n:number}).n;
   const total=(this.db.query('SELECT COALESCE(SUM(bytes),0) AS n FROM (SELECT bytes FROM artifact_refs UNION ALL SELECT bytes FROM artifact_reservations)').get() as {n:number}).n;
   if(usage+ref.bytes>this.limits.artifacts||total+ref.bytes>this.limits.project)throw Error('ARTIFACT_QUOTA');
   this.db.query('INSERT INTO artifact_reservations VALUES(?,?,?)').run(runId,ref.hash,ref.bytes);
  });
  const directory=await pinnedDirectory(join(this.root,'artifacts'));
  try{
   await directory.verify();
   try{publishAt(directory.handle.fd,ref.hash,'.owned-'+ref.hash+'.tmp',text);}catch(error){if(String(error).includes('ARTIFACT_EXISTS'))await this.readArtifact(ref);else throw error;}
   await directory.handle.sync();await directory.verify();await this.readArtifact(ref);return ref;
  }finally{await directory.handle.close();}
 }
 reference(runId:string,ref:BlobRef):void{this.db.query('INSERT OR IGNORE INTO artifact_refs VALUES(?,?,?)').run(runId,ref.hash,ref.bytes);this.db.query('DELETE FROM artifact_reservations WHERE run_id=? AND hash=?').run(runId,ref.hash);}
 async readArtifact(ref:BlobRef):Promise<unknown>{return this.withRetentionRead(()=>this.readArtifactDetails(ref));}
 private async readArtifactDetails(ref:BlobRef):Promise<unknown>{
  if(!/^[a-f0-9]{64}$/.test(ref.hash)||!Number.isSafeInteger(ref.bytes)||ref.bytes<1||ref.bytes>1048576)throw Error('HISTORY_CORRUPT');
  try{const fd=await open(join(this.root,'artifacts',ref.hash),constants.O_RDONLY|constants.O_NOFOLLOW);let text:string;try{const info=await fd.stat();if(!info.isFile()||info.size!==ref.bytes)throw Error('size');text=await fd.readFile('utf8');}finally{await fd.close();}if(bytesHash(text)!==ref.hash)throw Error('checksum');return parseJSON(text);}catch{throw Error('HISTORY_CORRUPT');}
 }
 /** Ownership cleanup is not admission: it may shrink an over-capacity journal, never grow it. */
 release():void {
  if(!this.owner)return;this.assertOwner();if(this.db.inTransaction)throw Error('OWNER_RELEASE_IN_TRANSACTION');let began=false;
  try{
   this.db.exec('BEGIN IMMEDIATE');began=true;const owner=this.assertOwner(),before=(this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count;
   const result=this.db.query('UPDATE owners SET pid=0,token=? WHERE project=? AND epoch=? AND token=? AND pid=?').run('',this.project,owner.epoch,owner.token,process.pid);
   if(result.changes!==1)throw Error('STALE_OWNER');if((this.db.query('PRAGMA page_count').get() as {page_count:number}).page_count>before)throw Error('OWNER_RELEASE_GROWTH');
   this.db.exec('COMMIT');this.owner=undefined;
  }catch(error){
   let rolledBack=!began;try{if(began&&this.db.inTransaction)this.db.exec('ROLLBACK');rolledBack=!this.db.inTransaction;}catch{rolledBack=false;}
   if(!rolledBack||((error as {code?:string})?.code?.startsWith('SQLITE')&&!capacityError(error))){this.poisoned=true;this.fatalError??=error;}
   if(capacityError(error)&&rolledBack&&!this.poisoned)throw capacityFailure(error);throw error;
  }
 }
 private successor?:()=>Store|undefined;
 get retired(){return !!this.successor;}
 /** Handed over to a newer plugin version in this process: this connection becomes read-only and never owns again.
  * Ownership checks answer for the successor, so this version's session hooks keep guarding the successor's agents. */
 retire(successor:()=>Store|undefined):void {
  this.owner=undefined;this.successor=successor;
  try{this.db.exec('PRAGMA query_only=1');}catch{/* closed already */}
 }
 close():void{closeArtifactScan(this);try{this.checkpoint();}catch{/* best effort: SQLite also checkpoints when the last connection closes */}this.db.close();}
}
