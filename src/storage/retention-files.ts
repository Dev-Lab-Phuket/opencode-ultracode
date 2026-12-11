import {openSync,closeSync,fstatSync,lstatSync,opendirSync,constants,type Dir} from 'node:fs';
import {join} from 'node:path';
import type {Store} from './store';
import {retentionPolicy} from './retention-policy';
import {unlinkAt} from './publication';
import {retentionFaults} from './retention-faults';
const scans=new WeakMap<Store,{dir:Dir;dev:number;ino:number}>();
const completed=new WeakSet<Store>();
/** Closed read-root registry, audited in docs/retention.md. New artifact readers must
 * register their typed pointer here; prose/identity/source hashes are not pointers.
 */
export function artifactProtected(store:Store,hash:string){
 for(const [table,column] of [['artifact_refs','hash'],['artifact_reservations','hash'],['host_calls','blob'],['attempt_results','blob'],['completion_deliveries','blob']])if(store.db.query('SELECT 1 FROM '+table+' WHERE '+column+'=? LIMIT 1').get(hash))return true;
 return false;
}
/** Called after all pointer-bearing payloads were pruned, within the archive transaction. */
export function releaseArchiveReferences(store:Store,id:string){
 if(!store.db.inTransaction)throw Error('RETENTION_TRANSACTION_REQUIRED');
 if(!store.db.query('SELECT 1 FROM run_archives WHERE run_id=?').get(id))return;
 for(const row of store.db.query('SELECT hash FROM artifact_refs WHERE run_id=?').all(id) as {hash:string}[]){
  const pointer=store.db.query('SELECT 1 FROM host_calls WHERE run_id=? AND blob=? UNION SELECT 1 FROM attempt_results WHERE run_id=? AND blob=? UNION SELECT 1 FROM completion_deliveries WHERE run_id=? AND blob=? UNION SELECT 1 FROM artifact_reservations WHERE run_id=? AND hash=?').get(id,row.hash,id,row.hash,id,row.hash,id,row.hash);
  if(!pointer)store.db.query('DELETE FROM artifact_refs WHERE run_id=? AND hash=?').run(id,row.hash);
 }
}
/** Bounded streaming enumeration. Restart safely starts another sweep; no temp names are deleted.
 * No await between final reference check and descriptor-relative unlink. Same-UID attackers excluded.
 */
export function collectArtifacts(store:Store,setting:unknown){
 const policy=retentionPolicy(setting);let scanned=0,filesDeleted=0,bytesDeleted=0,protectedFiles=0,skippedEntries=0,failures=0,continuation=false;
 if(policy===false||completed.has(store))return {scanned,filesDeleted,bytesDeleted,protectedFiles,skippedEntries,failures,continuation};
 const path=join(store.root,'artifacts'),fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW),identity=fstatSync(fd);
 const verify=()=>{store.assertOwner();const current=lstatSync(path);if(!current.isDirectory()||current.isSymbolicLink()||current.dev!==identity.dev||current.ino!==identity.ino||identity.uid!==process.getuid?.()||(identity.mode&0o077))throw Error('STORAGE_DIRECTORY_CHANGED');};
 try{
  verify();let scan=scans.get(store);if(scan&&(scan.dev!==identity.dev||scan.ino!==identity.ino)){scan.dir.closeSync();scans.delete(store);throw Error('STORAGE_DIRECTORY_CHANGED');}
  if(!scan){scan={dir:opendirSync(path),dev:identity.dev,ino:identity.ino};scans.set(store,scan);}
  for(;scanned<policy.artifactBatch;scanned++){
   const entry=scan.dir.readSync();if(!entry){scan.dir.closeSync();scans.delete(store);completed.add(store);break;}
   if(!/^[a-f0-9]{64}$/.test(entry.name)||!entry.isFile()||entry.isSymbolicLink()){skippedEntries++;continue;}
   verify();if(artifactProtected(store,entry.name)){protectedFiles++;continue;}
   try{const info=lstatSync(join(path,entry.name));if(!info.isFile()||info.isSymbolicLink()){skippedEntries++;continue;}verify();retentionFaults.get(store)?.('before-unlink');verify();if(artifactProtected(store,entry.name)){protectedFiles++;continue;}if(unlinkAt(fd,entry.name)){filesDeleted++;bytesDeleted+=info.size;retentionFaults.get(store)?.('after-unlink');}verify();}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')failures++;}
  }
  continuation=scans.has(store);verify();
 }catch(error){closeArtifactScan(store);throw error;}finally{closeSync(fd);}
 return {scanned,filesDeleted,bytesDeleted,protectedFiles,skippedEntries,failures,continuation};
}
export function closeArtifactScan(store:Store){completed.delete(store);const scan=scans.get(store);if(scan){scan.dir.closeSync();scans.delete(store);}}
