import {Store} from './store';
/** Shared public-export/digest redaction. Payload-bearing keys are never published. */
export function redactDigest(value:unknown):unknown {
 if(typeof value==='string'){let text=value.replace(/(?:Bearer\s+)[\w.\-]+/gi,'[REDACTED]').replace(/(?:sk-|ghp_|github_pat_)[\w-]+/g,'[REDACTED]').replace(/((?:password|secret|token|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi,'$1[REDACTED]');for(const [key,secret] of Object.entries(process.env))if(/secret|token|password|key|credential/i.test(key)&&secret&&secret.length>=4)text=text.split(secret).join('[REDACTED]');return text;}
 if(Array.isArray(value))return value.map(redactDigest);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!/(prompt|transcript|tool|environment|^env$|credential|password|secret|token|diff|source)/i.test(k)).map(([k,v])=>[k,redactDigest(v)]));
 return value;
}
/** Explicit local-owner API. No scheduler, workspace traversal or recursive removal. */
export function exportRun(store:Store,id:string,options:{rawLocal?:boolean}={}){
 store.assertOwner();const run=store.get(id);
 if(options.rawLocal)return {warning:'RAW LOCAL EXPORT: may contain secrets, prompts, paths and tool results. Do not share.',run,events:store.db.query('SELECT * FROM run_events WHERE run_id=? ORDER BY seq').all(id),calls:store.calls(id)};
 return {redacted:true,run:{state:String(redactDigest(run.state)),generation:run.generation,calls:run.calls,attempts:run.attempts},eventCount:(store.db.query('SELECT COUNT(*) AS n FROM run_events WHERE run_id=?').get(id) as {n:number}).n};
}
/** Retain everything by default. Explicit IDs and confirmation are mandatory.
 * Artifacts remain content-addressed and quota-accounted: no unsafe unlink race.
 * Journal pruning is a tombstone, not a vacuum or deletion of workspace history.
 */
export function pruneRunJournal(store:Store,id:string,options:{confirm:boolean}){
 if(!options.confirm)throw Error('RETENTION_CONFIRMATION_REQUIRED');
 return store.transaction(()=>{
  const run=store.get(id);
  if(!['succeeded','failed','stopped','superseded'].includes(run.state))throw Error('RETENTION_RUN_REQUIRED');
  if(store.calls(id).some(c=>!c.blob&&c.state!=='cancelled')||store.db.query("SELECT 1 FROM completion_deliveries WHERE run_id=? AND state!='accepted'").get(id))throw Error('RETENTION_UNRESOLVED_EFFECTS');
  // Any linked revision/child can still need the original history for inspection.
  if(store.db.query('SELECT 1 FROM runs WHERE parent=?').get(id))throw Error('RETENTION_LINKED_HISTORY');
  const revisions=store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_revisions'").get();
  if(revisions&&store.db.query('SELECT 1 FROM proposal_revisions WHERE run_id=? OR proposal_id=?').get(id,id))throw Error('RETENTION_LINKED_HISTORY');
  const count=(store.db.query('SELECT COUNT(*) AS n FROM run_events WHERE run_id=?').get(id) as {n:number}).n;
  store.db.query('DELETE FROM run_events WHERE run_id=?').run(id);
  store.db.query('INSERT INTO retention_audit(run_id,action) VALUES(?,?)').run(id,'explicit-terminal-journal-prune');
  return {prunedEvents:count,artifactsRetained:true,workspaceUntouched:true};
 });
}
