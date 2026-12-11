import {createHash} from 'node:crypto';
import {canonical,object,type JSONValue} from '../contracts/json';
import type {Store} from './store';
export interface WorkflowSource {name:string;source:string}
export interface WorkflowRef {name:string;hash:string}
// Local digests keep this module free of a value import from store.ts, which imports it.
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
// The launch form is hashed without the 1 MiB stored-JSON limit: only references are stored.
const IDENTITY_BYTES=64*1024*1024;
const terminal="('succeeded','failed','stopped','cancelled','superseded')";
/** Saved-workflow catalog of a launch as content references. */
export function workflowRefs(workflows:readonly WorkflowSource[]):WorkflowRef[]{return workflows.map(w=>({name:w.name,hash:sha(w.source)}));}
/**
 * Content-addressed once per store instead of copied into every run snapshot: a project with many saved
 * workflows otherwise stores the whole catalog with each launch and every status read pays for it.
 * Call inside the transaction that writes the referencing run, so a reference never exists without its source.
 */
export function storeWorkflowSources(store:Store,workflows:readonly WorkflowSource[]){for(const w of workflows)store.db.query('INSERT OR IGNORE INTO workflow_sources VALUES(?,?)').run(sha(w.source),w.source);}
/** Nested-workflow catalog of a run: legacy inline sources, or verified content references. */
export function loadWorkflows(store:Store,policy:Record<string,unknown>):WorkflowSource[]|undefined{
 if(Array.isArray(policy.workflows))return policy.workflows as WorkflowSource[];
 if(!Array.isArray(policy.workflowRefs))return undefined;
 return (policy.workflowRefs as WorkflowRef[]).map(ref=>{
  const row=store.db.query('SELECT source FROM workflow_sources WHERE hash=?').get(ref.hash) as {source:string}|null;
  if(!row||sha(row.source)!==ref.hash)throw Error('HISTORY_CORRUPT: saved workflow '+ref.name+' source is unavailable');
  return {name:ref.name,source:row.source};
 });
}
/** Stored policy: an inline catalog (or one already referenced) becomes references; returns the catalog to store. */
export function compactPolicy(store:Store,policy:JSONValue):{policy:JSONValue;catalog:WorkflowSource[]}{
 if(!policy||typeof policy!=='object'||Array.isArray(policy))return {policy,catalog:[]};
 const catalog=loadWorkflows(store,policy);if(!catalog)return {policy,catalog:[]};
 const {workflows:_w,workflowRefs:_r,...rest}=policy;return {policy:{...rest,workflowRefs:workflowRefs(catalog)} as unknown as JSONValue,catalog};
}
function launchForm<T extends {policy?:unknown}>(snapshot:T,catalog:WorkflowSource[]):T{
 const {workflowRefs:_r,...rest}=object(snapshot.policy);return {...snapshot,policy:{...rest,workflows:catalog}};
}
/**
 * A run's identity covers every saved-workflow source byte: it hashes the snapshot as launched, with references
 * replaced by their sources. Legacy inline snapshots hash unchanged, and migrating them keeps their identity,
 * so approvals, revisions, events and archives never need rewriting. A missing or altered source fails closed.
 */
export function runIdentity(store:Store,snapshot:{policy?:unknown},catalog?:WorkflowSource[]):string{
 const policy=snapshot.policy&&typeof snapshot.policy==='object'&&!Array.isArray(snapshot.policy)?snapshot.policy as Record<string,unknown>:undefined;
 const expanded=policy&&Array.isArray(policy.workflowRefs)&&!Object.hasOwn(policy,'workflows')?launchForm(snapshot,catalog??loadWorkflows(store,policy)!):snapshot;
 return sha(canonical(expanded,IDENTITY_BYTES));
}
/** Retention reclaims sources no run references (archived runs keep no policy). Runs inside maintenance only. */
export function collectWorkflowSources(store:Store){
 return store.db.query("DELETE FROM workflow_sources WHERE hash NOT IN (SELECT json_extract(j.value,'$.hash') FROM runs r, json_each(r.snapshot,'$.policy.workflowRefs') j WHERE json_valid(r.snapshot))").run().changes;
}
function catalogOf(value:unknown):WorkflowSource[]|undefined{
 if(!Array.isArray(value)||!value.every(w=>w&&typeof w==='object'&&typeof (w as WorkflowSource).name==='string'&&typeof (w as WorkflowSource).source==='string'))return undefined;
 return value as WorkflowSource[];
}
/**
 * One batch of the migration of settled runs from inline catalogs to references, after `cursor` (a runs rowid).
 * Each rewrite is verified to keep the run identity; a run whose stored identity does not match is left untouched.
 * Snapshots shrink before sources are inserted, so the batch reuses the pages it frees and never grows the journal.
 */
export function migrateInlineCatalogs(store:Store,cursor:number,limit:number){
 const rows=store.db.query("SELECT rowid,id,identity,state IN "+terminal+" AS settled,snapshot FROM runs WHERE rowid>? AND json_valid(snapshot) AND json_type(snapshot,'$.policy.workflows')='array' ORDER BY rowid LIMIT ?").all(cursor,limit) as {rowid:number;id:string;identity:string;settled:number;snapshot:string}[];
 const pending:WorkflowSource[]=[],written:{id:string;identity:string;snapshot:Record<string,unknown>}[]=[];let skipped=0;
 for(const row of rows){
  // Live runs keep their inline catalog until they settle; a later start migrates them.
  if(!row.settled){skipped++;continue;}
  const snapshot=JSON.parse(row.snapshot) as Record<string,unknown>,catalog=catalogOf(object(snapshot.policy).workflows);
  if(!catalog||sha(canonical(snapshot,IDENTITY_BYTES))!==row.identity){skipped++;continue;}
  const {workflows:_w,...rest}=object(snapshot.policy),compact={...snapshot,policy:{...rest,workflowRefs:workflowRefs(catalog)}};
  // Entries with fields beyond name and source cannot be represented by references: keep them inline.
  if(runIdentity(store,compact,catalog.map(w=>({name:w.name,source:w.source})))!==row.identity){skipped++;continue;}
  store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(canonical(compact),row.id);pending.push(...catalog);written.push({id:row.id,identity:row.identity,snapshot:compact});
 }
 storeWorkflowSources(store,pending);
 for(const run of written)if(runIdentity(store,run.snapshot)!==run.identity)throw Error('HISTORY_CORRUPT: catalog migration changed run identity '+run.id);
 return {migrated:written.length,skipped,cursor:rows.at(-1)?.rowid??cursor,done:rows.length<limit};
}
