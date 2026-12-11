import {lstat,opendir} from 'node:fs/promises';
import {archiveEligibility} from './archives';
import {artifactProtected} from './retention-files';
import {join} from 'node:path';
import type {Store} from './store';
import {retentionPolicy} from './retention-policy';
import {inspectionEligibility,lastRetentionSweep} from './retention-store';

const replayTables=['runs','run_events','host_calls','attempt_results','rejected_calls','completion_deliveries','delivery_texts','native_inspection','native_attempt_details'] as const;
/** Read-only inventory, not an eligibility proof. No payload text is returned. */
export async function retentionReport(store:Store,setting:unknown=undefined,now=Date.now(),ids?:string[]){return store.withRetentionRead(()=>reportDetails(store,setting,now,ids));}
async function reportDetails(store:Store,setting:unknown,now:number,ids?:string[]){
 store.assertOwner();const policy=retentionPolicy(setting);
 const tables=new Set((store.db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
 const categories:Record<string,{records:number;logicalBytes:number}>={};
 for(const table of replayTables){
  if(!tables.has(table))continue;
  const columns=(store.db.query('PRAGMA table_info('+table+')').all() as {name:string}[]).map(row=>row.name);
  const expression=columns.map(column=>'COALESCE(length(CAST("'+column+'" AS BLOB)),0)').join('+');
  const row=store.db.query('SELECT COUNT(*) AS records,COALESCE(SUM('+expression+'),0) AS logicalBytes FROM '+table).get() as {records:number;logicalBytes:number};
  categories[table]=row;
 }
 const page=(name:string)=>(Object.values(store.db.query('PRAGMA '+name).get() as Record<string,number>)[0]!);
 const pageSize=page('page_size'),allocatedPages=page('page_count'),freePages=page('freelist_count');
 const states=store.db.query('SELECT state,COUNT(*) AS count FROM runs GROUP BY state ORDER BY state').all() as {state:string;count:number}[];
 const families=tables.has('proposal_revisions')?(store.db.query('SELECT COUNT(*) AS n FROM (SELECT run_id FROM proposal_revisions UNION SELECT id FROM runs WHERE id NOT IN (SELECT proposal_id FROM proposal_revisions))').get() as {n:number}).n:(store.db.query('SELECT COUNT(*) AS n FROM runs').get() as {n:number}).n;
 const refs=store.db.query('SELECT COUNT(*) AS records,COALESCE(SUM(bytes),0) AS accountedBytes FROM artifact_refs').get() as {records:number;accountedBytes:number};
 const reservations=store.db.query('SELECT COUNT(*) AS records,COALESCE(SUM(bytes),0) AS accountedBytes FROM artifact_reservations').get() as {records:number;accountedBytes:number};
 // Bounded directory enumeration; names and payloads never leave this report.
 let files=0,bytes=0,skippedEntries=0,scanned=0,continuation=false,candidateFiles=0,candidateBytes=0;
 const maximum=policy===false?100:policy.artifactBatch;
 const directory=join(store.root,'artifacts'),identity=await lstat(directory);
 if(!identity.isDirectory()||identity.isSymbolicLink())throw Error('STORAGE_DIRECTORY_CHANGED');
 const entries=await opendir(directory);
 for await(const entry of entries){
  if(scanned===maximum){continuation=true;break;}scanned++;
  if(!/^[a-f0-9]{64}$/.test(entry.name)||!entry.isFile()||entry.isSymbolicLink()){skippedEntries++;continue;}
  try{const stat=await lstat(join(directory,entry.name));if(!stat.isFile()||stat.isSymbolicLink()){skippedEntries++;continue;}files++;bytes+=stat.size;if(!artifactProtected(store,entry.name)){candidateFiles++;candidateBytes+=stat.size;}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;skippedEntries++;}
 }
 const fileClasses:Record<string,{scanned:number;observedBytes:number;skipped:number;continuation:boolean}>={};
 for(const kind of ['runs','digests']){
  let scanned=0,observedBytes=0,skipped=0,more=false;
  try{const path=join(store.root,kind),identity=await lstat(path);if(identity.isSymbolicLink()||!identity.isDirectory())throw Error('STORAGE_DIRECTORY_CHANGED');const dir=await opendir(path);for await(const entry of dir){if(scanned===maximum){more=true;break;}scanned++;if(!entry.isFile()||entry.isSymbolicLink()){skipped++;continue;}const info=await lstat(join(path,entry.name));if(info.isFile()&&!info.isSymbolicLink())observedBytes+=info.size;else skipped++;}const after=await lstat(path);if(after.dev!==identity.dev||after.ino!==identity.ino)throw Error('STORAGE_DIRECTORY_CHANGED');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  fileClasses[kind]={scanned,observedBytes,skipped,continuation:more};
 }
 const current=await lstat(directory);if(current.isSymbolicLink()||current.dev!==identity.dev||current.ino!==identity.ino)throw Error('STORAGE_DIRECTORY_CHANGED');
 store.assertOwner();
 const inspection=inspectionEligibility(store,setting,now),archive=archiveEligibility(store,policy,now,ids),lastSweep=lastRetentionSweep(store);
 const remaining=(store.db.query('SELECT COUNT(*) AS n FROM runs WHERE rowid>?').get(lastSweep?.cursor??0) as {n:number}).n;
 return {operation:'report',dryRun:true,policy,implementation:'artifact-reclamation',mutationAvailable:policy!==false,capabilities:{inspectionExpiry:true,archive:true,gc:true,compact:true},lastSweep,inspection,archive,maintenance:{cursor:lastSweep?.cursor??0,remaining,continuation:policy!==false&&remaining>policy.familyBatch},
  families,states,candidates:inspection.eligible,protected:states.reduce((n,s)=>n+s.count,0)-inspection.eligible,skippedReasons:inspection.skippedReasons,
  categories,fileClasses,artifacts:{references:refs,reservations,scanned,regularHashFiles:files,observedBytes:bytes,candidateFiles,candidateBytes,skippedEntries,continuation,maximum,complete:!continuation},
  sqlite:{pageSize,allocatedPages,freePages,allocatedBytes:pageSize*allocatedPages,freeBytes:pageSize*freePages},
  estimate:{reclaimableLogicalBytes:Math.max(inspection.estimatedLogicalBytes,archive.estimatedLogicalBytes),coverage:{inspection:inspection.coverage,archive:archive.coverage},complete:archive.coverage.complete,kind:archive.coverage.complete?'complete':'lower-bound',overlap:'Inspection and archive logical estimates may overlap; not additive filesystem savings.'},actual:{detailsExpired:0,familiesArchived:0,filesDeleted:0,bytesDeleted:0},
  batchLimit:policy===false?null:policy.familyBatch,continuation,
  limitations:['Inventory is not an eligibility or deletion authorization.','Database categories count encoded column bytes, excluding SQLite row/index overhead.','Filesystem observations are not an atomic snapshot; referenced and reserved bytes may overlap.','Script/digest usage is a bounded sample of store-owned directories only. External, edited and unknown scripts remain unbounded; digest/proof metadata grows with history.']};
}
