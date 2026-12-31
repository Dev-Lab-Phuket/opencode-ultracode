import {statSync,statfsSync} from 'node:fs';
import {join} from 'node:path';
import type {Store} from './store';
function page(store:Store,name:string){return Object.values(store.db.query('PRAGMA '+name).get() as Record<string,number>)[0]!;}
// The database file reflects every commit only after the write-ahead log is folded in.
function receipt(store:Store){store.checkpoint();const pageSize=page(store,'page_size'),allocatedPages=page(store,'page_count'),freePages=page(store,'freelist_count');return {dbBytes:statSync(join(store.root,'journal.sqlite')).size,pageSize,allocatedPages,freePages,allocatedBytes:pageSize*allocatedPages,freeBytes:pageSize*freePages};}
function integrity(store:Store){const rows=store.db.query('PRAGMA integrity_check').all() as Record<string,string>[];if(rows.length!==1||Object.values(rows[0]!)[0]!=='ok')throw Error('RETENTION_INTEGRITY');}
function counts(store:Store){return (store.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[]).map(({name})=>[name,(store.db.query('SELECT COUNT(*) AS n FROM "'+name.replaceAll('"','""')+'"').get() as {n:number}).n]);}
const finished="('succeeded','failed','stopped','superseded')";
/** Explicit only. The caller authorizes root/project/native permissions before entering. */
export function compactRetention(store:Store,active:()=>boolean){return store.withMaintenance(()=>{
 if(store.db.inTransaction)throw Error('RETENTION_OPEN_TRANSACTION');
 if(active()||store.db.query('SELECT 1 FROM runs WHERE state NOT IN '+finished+' LIMIT 1').get())throw Error('RETENTION_RUNTIME_BUSY');
 // Finished runs keep unsettled and uncertain records forever. VACUUM preserves every row, so only records without a
 // finished run refuse; otherwise one lost agent would block compaction of its project for good.
 const open=' AND run_id NOT IN (SELECT id FROM runs WHERE state IN '+finished+') LIMIT 1';
 if(store.db.query("SELECT 1 FROM completion_deliveries WHERE state!='accepted' LIMIT 1").get()||store.db.query('SELECT 1 FROM artifact_reservations WHERE true'+open).get())throw Error('RETENTION_PENDING_PUBLICATION');
 if(store.db.query("SELECT 1 FROM host_calls WHERE state NOT IN ('settled','cancelled')"+open).get()||store.db.query("SELECT 1 FROM attempts WHERE state NOT IN ('settled','cancelled','not-created','stalled')"+open).get()||store.db.query("SELECT 1 FROM run_events WHERE type IN ('AttemptUncertain','NotificationUncertain','WorkspaceChangeWarning')"+open).get())throw Error('RETENTION_RUNTIME_BUSY');
 const before=receipt(store),space=statfsSync(store.root),temp=statfsSync(process.env.SQLITE_TMPDIR??process.env.TMPDIR??'/tmp'),required=before.dbBytes*2+1048576;
 if(space.bavail*space.bsize<required||temp.bavail*temp.bsize<required)throw Error('RETENTION_DISK_SPACE');
 integrity(store);const history=JSON.stringify(counts(store));store.assertOwner();store.db.exec('VACUUM');store.assertOwner();integrity(store);
 if(JSON.stringify(counts(store))!==history)throw Error('RETENTION_HISTORY_CHANGED');
 const after=receipt(store);return {operation:'compact',dryRun:false,exitCode:0,before,after,reclaimedBytes:Math.max(0,before.dbBytes-after.dbBytes),integrity:'ok',historyCountsPreserved:true};
 });}
