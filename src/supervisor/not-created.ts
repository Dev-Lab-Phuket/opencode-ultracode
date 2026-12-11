import {randomUUID} from 'node:crypto';
import type {Store} from '../storage/store';
import type {Prepared} from './controller';
/** Caller holds a guarded transaction; stalled attempts are revoked and interrupted before replacement. */
export function resetNotCreated(store:Store,p:Prepared,reason:string,state:'not-created'|'stalled'='not-created'){
 const row=store.call(p.runId,p.ordinal),run=store.head(p.runId);
 if(!row||row.blob||row.release_seq!==null||row.attempt_id!==p.attemptId||row.session_id!==p.sessionId||row.input_id!==p.inputId)throw Error('STALE_ATTEMPT');
 if(run.attempts>=1000)throw Error('AGENT_BUDGET');
 const attemptId=randomUUID(),sessionId='ses_'+randomUUID(),inputId='msg_'+randomUUID(),epoch=store.assertOwner().epoch;
 store.db.query("UPDATE attempts SET state=? WHERE id=?").run(state,p.attemptId);
 store.db.query("UPDATE host_calls SET attempt_id=?,session_id=?,input_id=?,owner_epoch=?,state='prepared' WHERE run_id=? AND ordinal=?").run(attemptId,sessionId,inputId,epoch,p.runId,p.ordinal);
 store.db.query('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(attemptId,p.runId,p.ordinal,sessionId,inputId,'prepared',epoch,run.attempts+1);
 store.db.query('UPDATE runs SET attempts=attempts+1 WHERE id=?').run(p.runId);
 store.event(p.runId,state==='stalled'?'AttemptPrepared':'AttemptNotCreated',{ordinal:p.ordinal,attemptId:p.attemptId,sessionId:p.sessionId,reason,replacementAttemptId:attemptId});
}
