import type {Database} from 'bun:sqlite';
import {canonical} from '../contracts/json';
import type {Milestone,RoadmapHistory} from './types';

/** Additive schema: deliberately independent of Store's runtime module. */
export const roadmapHistoryTable='CREATE TABLE IF NOT EXISTS roadmap_history(roadmap_id TEXT NOT NULL,revision INTEGER NOT NULL,reason TEXT NOT NULL,change TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(roadmap_id,revision))';

function compactChange(change:string,milestones:Milestone[]):string {
 let delta:Record<string,unknown>;try{delta=JSON.parse(change);}catch{return change;}
 if(!delta||typeof delta!=='object'||!Array.isArray(delta.milestones))return change;
 let changed=false;
 for(const value of delta.milestones){
  if(!value||typeof value!=='object'||!Array.isArray(value.evidenceAdded)||Object.hasOwn(value,'evidenceRefs'))continue;
  const evidence=milestones.find(m=>m.id===value.id)?.evidence;if(!evidence)continue;
  const refs:number[]=[];let cursor=0;
  for(const copy of value.evidenceAdded){const key=canonical(copy);let index=cursor;while(index<evidence.length&&canonical(evidence[index])!==key)index++;if(index===evidence.length)break;refs.push(index);cursor=index+1;}
  if(refs.length!==value.evidenceAdded.length)continue;
  value.evidenceRefs=refs;delete value.evidenceAdded;changed=true;
 }
 return changed?canonical(delta):change;
}

/** Each rewrite is atomic; conflicts or malformed data leave the original payload untouched. */
export function migrateRoadmapHistory(db:Database,roadmapId:string){
 const migrate=()=>{
  const row=db.query('SELECT payload FROM roadmaps WHERE id=?').get(roadmapId) as {payload:string}|null;if(!row)return;
  const roadmap=JSON.parse(row.payload);if(!Array.isArray(roadmap.history)||!roadmap.history.length)return;
  const entries:RoadmapHistory[]=roadmap.history.map((entry:RoadmapHistory)=>({...entry,change:compactChange(entry.change,roadmap.milestones)}));
  const insert=db.query('INSERT OR IGNORE INTO roadmap_history VALUES(?,?,?,?,?)');
  for(const entry of entries){
   insert.run(roadmapId,entry.revision,entry.reason,entry.change,entry.at);
   const saved=db.query('SELECT revision,reason,change,at FROM roadmap_history WHERE roadmap_id=? AND revision=?').get(roadmapId,entry.revision);
   if(canonical(saved)!==canonical(entry))throw Error('ROADMAP_HISTORY_MIGRATION_CONFLICT');
  }
  const total=(db.query('SELECT COUNT(*) AS n FROM roadmap_history WHERE roadmap_id=?').get(roadmapId) as {n:number}).n;
  if(total<entries.length)throw Error('ROADMAP_HISTORY_MIGRATION_INCOMPLETE');
  roadmap.history=[];delete roadmap.historyTotal;delete roadmap.storage;
  db.query('UPDATE roadmaps SET payload=? WHERE id=?').run(canonical(roadmap),roadmapId);
 };
 db.transaction(migrate).immediate();
}

/** Best effort at open: retry any failed roadmap on a later open or before its next save. */
export function migrateRoadmapHistories(db:Database){
 for(const row of db.query("SELECT id FROM roadmaps WHERE json_array_length(payload,'$.history')>0").all() as {id:string}[]){try{migrateRoadmapHistory(db,row.id);}catch{}}
}
