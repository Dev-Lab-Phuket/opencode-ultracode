import type {Store} from '../storage/store';
export type DisplayState='running'|'recovering'|'blocked'|'paused'|'done'|'failed'|'incomplete';
export const incompleteLaunchReason='Launch was not authorized; no workflow execution started.';
/** Read the authorization journal directly, including for services retained across reload. */
export function launchPresentation(store:Store,id:string,state:string):{displayState?:'incomplete';displayReason?:string}{
 if(state!=='awaiting_approval')return {};
 // Fail closed on inconsistent/recovered history: missing authorization alone is not proof of no execution.
 const row=store.head(id);if(row.state!==state||row.calls!==0||row.attempts!==0)return {};
 const evidence=store.db.query("SELECT 1 FROM workflow_approvals WHERE run_id=? UNION ALL SELECT 1 FROM host_calls WHERE run_id=? UNION ALL SELECT 1 FROM attempts WHERE run_id=? UNION ALL SELECT 1 FROM run_events WHERE run_id=? AND type='RunAuthorized' LIMIT 1").get(id,id,id,id);
 return evidence?{}:{displayState:'incomplete',displayReason:incompleteLaunchReason};
}
export function displayState(state:string,active=false,recovery=false):DisplayState{if(state==='blocked')return 'blocked';if(state==='paused'||state==='pausing')return 'paused';if(['succeeded','settled','completed','done'].includes(state))return 'done';if(['failed','error','stopped','cancelled','superseded'].includes(state))return 'failed';if(active)return recovery?'recovering':'running';return 'running';}
