import {Store} from '../storage/store';
export interface LimitWait {ordinal:number;attemptId:string;waitNumber:number;reason:string;provider:string;model:string;resetAt:number}
export function limitWaits(store:Store,id:string):LimitWait[]{return (store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='LimitWait' ORDER BY seq").all(id) as {payload:string}[]).map(r=>JSON.parse(r.payload));}
export function pendingLimitWaits(store:Store,id:string):LimitWait[]{
 const continued=new Set((store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='LimitContinuation' ORDER BY seq").all(id) as {payload:string}[]).map(r=>JSON.parse(r.payload).waitNumber));
 return limitWaits(store,id).filter(w=>!continued.has(w.waitNumber)&&store.call(id,w.ordinal)?.attempt_id===w.attemptId&&!store.call(id,w.ordinal)?.blob);
}
