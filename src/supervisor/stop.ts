import {Store} from '../storage/store';import {parseJSON} from '../contracts/json';import {outcome} from '../contracts/v1';import type {DurableAdapter,Prepared} from './controller';
const bounded=<T>(operation:()=>Promise<T>,fallback:T):Promise<T>=>new Promise(resolve=>{const timer=setTimeout(()=>resolve(fallback),2500);Promise.resolve().then(operation).then(v=>{clearTimeout(timer);resolve(v);},()=>{clearTimeout(timer);resolve(fallback);});});
/** No guest VM or new admission: reconcile only durable physical identities. */
export async function settleStop(store:Store,adapter:DurableAdapter,id:string):Promise<'stopped'|'failed'>{
 const owner=store.assertOwner();let uncertain=false;
 for(const row of store.calls(id)){
  if(row.blob||row.state==='cancelled')continue;
  const current=()=>{const call=store.call(id,row.ordinal);if(store.assertOwner().epoch!==owner.epoch||!call||call.attempt_id!==row.attempt_id)throw Error('STALE_STOP');};
  let confirmed=row.state==='prepared';
  if(!confirmed){const prepared:Prepared={runId:id,ordinal:row.ordinal,attemptId:row.attempt_id,sessionId:row.session_id,inputId:row.input_id,epoch:row.owner_epoch,spec:parseJSON(row.spec) as never};const observed=await bounded(()=>adapter.reconcile(prepared),{status:'unknown'} as const);current();
   if(observed.status==='running'){confirmed=await bounded(()=>observed.attempt.interrupt(),'unknown' as const)==='confirmed';current();}
   else if(observed.status==='completed'||observed.status==='failed'){try{const value=outcome(observed.value);confirmed=value.ok?observed.status==='completed':observed.status==='failed'&&value.error.outcomeCertainty!=='unknown';}catch{confirmed=false;}}
  }
  if(!confirmed){uncertain=true;continue;}
  store.transaction(()=>{current();store.db.query('UPDATE host_calls SET state=? WHERE run_id=? AND ordinal=?').run('cancelled',id,row.ordinal);store.db.query('UPDATE attempts SET state=? WHERE id=?').run('cancelled',row.attempt_id);store.event(id,'ControlSettled',{action:'stop-attempt',ordinal:row.ordinal,attemptId:row.attempt_id});});adapter.releaseTranscript?.(row.session_id);
 }
 const state=uncertain?'failed':'stopped';store.transaction(()=>{store.db.query('UPDATE runs SET state=? WHERE id=?').run(state,id);store.event(id,'ControlSettled',{action:'stop',state,uncertain});});return state;
}
