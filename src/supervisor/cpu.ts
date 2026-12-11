import {Store} from '../storage/store';
interface Budget {live_ms:number;replay_ms:number;grant_ms:number;grant_kind:'live'|'replay'}
// Grants are pessimistically debited BEFORE a turn. Lost checkpoints do not refund.
export class CpuBudget {
 constructor(private store:Store,private id:string,private limit:number){store.transaction(()=>{store.db.query('INSERT OR IGNORE INTO cpu_budget(run_id) VALUES(?)').run(id);});}
 grant(kind:'live'|'replay'):number{
  return this.store.transaction(()=>{const row=this.store.db.query('SELECT * FROM cpu_budget WHERE run_id=?').get(this.id) as Budget;
   const used=kind==='live'?row.live_ms:row.replay_ms,remaining=Math.floor(this.limit-used);if(remaining<1)throw Error(kind==='live'?'CPU_BUDGET_EXHAUSTED':'REPLAY_CPU_BUDGET_EXHAUSTED');
   const grant=Math.min(1000,remaining),column=kind==='live'?'live_ms':'replay_ms';
   this.store.db.query('UPDATE cpu_budget SET '+column+'='+column+'+?,grant_ms=?,grant_kind=? WHERE run_id=?').run(grant,grant,kind,this.id);return grant;
  });
 }
 settle(spent:number):void{
  this.store.transaction(()=>{const row=this.store.db.query('SELECT * FROM cpu_budget WHERE run_id=?').get(this.id) as Budget;if(!row.grant_ms||!Number.isFinite(spent)||spent<0||spent>row.grant_ms+250)throw Error('CPU_ACCOUNTING');
   const column=row.grant_kind==='live'?'live_ms':'replay_ms';this.store.db.query('UPDATE cpu_budget SET '+column+'='+column+'-?+?,grant_ms=0 WHERE run_id=?').run(row.grant_ms,spent,this.id);
  });
 }
}
